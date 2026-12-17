/*
 * Runs one program in a pseudo terminal and connects it with the editor.
 *
 *   ispf-pty <process id of the editor>
 *
 * Protocol: every message is a 4-byte little-endian length, one type byte and a
 * body. The length counts the type byte and the body. Numbers are in decimal.
 *
 *   editor -> helper   S strings     start: rows, columns, program, argument...
 *                                    Each string has its own 4-byte length. On
 *                                    Windows the third one is the command line.
 *                      I bytes       input, as if typed
 *                      R rows,cols   the size changed; 2 bytes each, little-endian
 *                      X             hang up, then kill
 *   helper -> editor   O bytes       output
 *                      E number      ended with this exit code; always the last message
 *                      K number      ended by this signal; always the last message
 *                      F text        could not start
 *
 * The end of standard input means that the editor is gone: the program is hung up
 * and killed. Output waits when the editor does not read it, so a flood of output
 * stops the program and does not fill the memory. Messages of the editor are always
 * read, so that Ctrl+C, a new size and the stop arrive although the program does not
 * read its input. Input that comes while too much is waiting is dropped instead.
 */
#ifdef _WIN32
#undef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#else
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#endif
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_MESSAGE (64u * 1024 * 1024)
#define CHUNK 65536
#define GRACE_MS 1000
/* With this much waiting for the program, more input is dropped. Whole messages count,
   so that one large paste is never cut; the queue stays below this plus MAX_MESSAGE. */
#define MAX_INPUT_QUEUE (4 * 1024 * 1024)

static void *checked(void *p) {
  if (!p) exit(70);
  return p;
}

static size_t number_at(const unsigned char *p) {
  return (size_t)p[0] | (size_t)p[1] << 8 | (size_t)p[2] << 16 | (size_t)p[3] << 24;
}

static void put_head(char *head, char type, size_t length) {
  size_t n = length + 1;
  for (int i = 0; i < 4; i++) head[i] = (char)((n >> (8 * i)) & 0xff);
  head[4] = type;
}

/* Bytes waiting to be written, from `at` to `length`. */
typedef struct { char *data; size_t length, at, capacity; } Queue;

static void append(Queue *q, const char *data, size_t length) {
  if (q->at == q->length) q->at = q->length = 0;
  if (q->length + length > q->capacity) {
    memmove(q->data, q->data + q->at, q->length - q->at);
    q->length -= q->at;
    q->at = 0;
    if (q->length + length > q->capacity) {
      q->capacity = (q->length + length) * 2;
      q->data = checked(realloc(q->data, q->capacity));
    }
  }
  memcpy(q->data + q->length, data, length);
  q->length += length;
}

static size_t waiting(const Queue *q) { return q->length - q->at; }

typedef struct { char *data; size_t length, at; } Reader;

/* The next string of a start message as a new C string, or NULL at the end. */
static char *next_string(Reader *r) {
  if (r->length - r->at < 4) return NULL;
  size_t n = number_at((const unsigned char *)r->data + r->at);
  r->at += 4;
  if (n > r->length - r->at) exit(72);
  char *text = checked(malloc(n + 1));
  memcpy(text, r->data + r->at, n);
  text[n] = 0;
  r->at += n;
  return text;
}

static int next_number(Reader *r) {
  char *text = next_string(r);
  int n = text ? atoi(text) : 0;
  free(text);
  return n > 0 && n < 10000 ? n : 24;
}

#ifdef _WIN32
/* ----------------------------------------------------------------- Windows */

#include <windows.h>

/* Loaded at run time, because Windows before 10 1809 does not have them. */
typedef void *Console;
typedef HRESULT (WINAPI *CreateConsole)(COORD, HANDLE, HANDLE, DWORD, Console *);
typedef HRESULT (WINAPI *ResizeConsole)(Console, COORD);
typedef void (WINAPI *CloseConsole)(Console);
static CreateConsole create_console;
static ResizeConsole resize_console;
static CloseConsole close_console;

#define PSEUDOCONSOLE_ATTRIBUTE 0x00020016

static HANDLE std_in, std_out, to_program, from_program, stop_event;
static CRITICAL_SECTION console_lock, input_lock;
static HANDLE input_event;
static Queue input;
static Console console;

static int read_all(char *data, size_t length) {
  while (length) {
    DWORD n = 0;
    if (!ReadFile(std_in, data, (DWORD)(length > CHUNK ? CHUNK : length), &n, NULL) || !n) return 0;
    data += n;
    length -= n;
  }
  return 1;
}

static int write_all(HANDLE to, const char *data, size_t length) {
  while (length) {
    DWORD n = 0;
    if (!WriteFile(to, data, (DWORD)(length > CHUNK ? CHUNK : length), &n, NULL) || !n) return 0;
    data += n;
    length -= n;
  }
  return 1;
}

static int send_message(char type, const char *data, size_t length) {
  char head[5];
  put_head(head, type, length);
  return write_all(std_out, head, 5) && write_all(std_out, data, length);
}

static void fail(const char *text) {
  char message[256];
  snprintf(message, sizeof message, "%s (Windows error %lu)", text, GetLastError());
  send_message('F', message, strlen(message));
  ExitProcess(69);
}

static char *receive(char *type, size_t *length) {
  unsigned char head[4];
  if (!read_all((char *)head, 4)) return NULL;
  size_t n = number_at(head);
  if (!n || n > MAX_MESSAGE) return NULL;
  char *data = checked(malloc(n));
  if (!read_all(data, n)) return NULL;
  *type = data[0];
  *length = n - 1;
  return data;
}

static COORD size_of(int rows, int cols) {
  COORD size = { (SHORT)cols, (SHORT)rows };
  return size;
}

/* Writes the input in a thread of its own, because the write waits when the console does
   not take more, and the size and the stop must still arrive then. */
static DWORD WINAPI write_program(void *unused) {
  static char data[CHUNK];
  for (;;) {
    EnterCriticalSection(&input_lock);
    size_t n = waiting(&input) < sizeof data ? waiting(&input) : sizeof data;
    if (n) memcpy(data, input.data + input.at, n);
    input.at += n;
    LeaveCriticalSection(&input_lock);
    if (!n) WaitForSingleObject(input_event, INFINITE);
    else if (!write_all(to_program, data, n)) return 0;
  }
}

static void take_input(const char *data, size_t length) {
  EnterCriticalSection(&input_lock);
  /* The console itself makes a signal of Ctrl+C, so that one is never dropped. */
  if (waiting(&input) < MAX_INPUT_QUEUE || (length == 1 && data[0] == 3)) append(&input, data, length);
  LeaveCriticalSection(&input_lock);
  SetEvent(input_event);
}

static DWORD WINAPI read_editor(void *unused) {
  char type;
  size_t length;
  char *data;
  while ((data = receive(&type, &length)) != NULL) {
    const unsigned char *body = (const unsigned char *)data + 1;
    if (type == 'I') take_input((const char *)body, length);
    if (type == 'R' && length == 4) {
      EnterCriticalSection(&console_lock);
      if (console) resize_console(console, size_of(body[0] | body[1] << 8, body[2] | body[3] << 8));
      LeaveCriticalSection(&console_lock);
    }
    free(data);
    if (type == 'X') break;
  }
  SetEvent(stop_event);
  return 0;
}

static DWORD WINAPI read_program(void *unused) {
  static char data[CHUNK];
  DWORD n;
  int editor = 1;
  /* Keep reading without an editor too: closing the console waits for its output. */
  while (ReadFile(from_program, data, sizeof data, &n, NULL) && n) {
    if (editor && !send_message('O', data, n)) editor = 0;
  }
  return 0;
}

static DWORD WINAPI close_thread(void *unused) {
  EnterCriticalSection(&console_lock);
  Console closing = console;
  console = NULL;
  LeaveCriticalSection(&console_lock);
  if (closing) close_console(closing);
  return 0;
}

int main(void) {
  std_in = GetStdHandle(STD_INPUT_HANDLE);
  std_out = GetStdHandle(STD_OUTPUT_HANDLE);
  SetHandleInformation(std_in, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(std_out, HANDLE_FLAG_INHERIT, 0);
  InitializeCriticalSection(&console_lock);
  InitializeCriticalSection(&input_lock);
  input_event = CreateEventW(NULL, FALSE, FALSE, NULL);

  char type;
  size_t length;
  char *start = receive(&type, &length);
  if (!start || type != 'S') ExitProcess(72);
  Reader r = { start + 1, length, 0 };
  int rows = next_number(&r);
  int cols = next_number(&r);
  char *line = next_string(&r);
  if (!line) ExitProcess(72);
  int wide_length = MultiByteToWideChar(CP_UTF8, 0, line, -1, NULL, 0);
  WCHAR *wide = checked(malloc(sizeof(WCHAR) * (size_t)(wide_length + 1)));
  MultiByteToWideChar(CP_UTF8, 0, line, -1, wide, wide_length);

  HMODULE kernel = GetModuleHandleW(L"kernel32.dll");
  *(FARPROC *)&create_console = GetProcAddress(kernel, "CreatePseudoConsole");
  *(FARPROC *)&resize_console = GetProcAddress(kernel, "ResizePseudoConsole");
  *(FARPROC *)&close_console = GetProcAddress(kernel, "ClosePseudoConsole");
  if (!create_console || !resize_console || !close_console) fail("A terminal needs Windows 10 version 1809 or later");

  HANDLE program_in = NULL, program_out = NULL;
  if (!CreatePipe(&program_in, &to_program, NULL, 0) || !CreatePipe(&from_program, &program_out, NULL, 0)) fail("No pipe could be created");
  HRESULT created = create_console(size_of(rows, cols), program_in, program_out, 0, &console);
  if (FAILED(created)) { SetLastError((DWORD)created); fail("No terminal could be created"); }
  CloseHandle(program_in);
  CloseHandle(program_out);

  /* Everything that the program starts belongs to this job. Windows ends the job
     when this process ends, also when it crashes or is killed. */
  HANDLE job = CreateJobObjectW(NULL, NULL);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  memset(&limits, 0, sizeof limits);
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits);

  STARTUPINFOEXW startup;
  PROCESS_INFORMATION process;
  memset(&startup, 0, sizeof startup);
  startup.StartupInfo.cb = sizeof startup;
  /* Without this flag the program would get the pipes of this process as its
     standard handles, and not the new console. */
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(NULL, 1, 0, &bytes);
  startup.lpAttributeList = checked(malloc(bytes));
  if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &bytes)
      || !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PSEUDOCONSOLE_ATTRIBUTE, console, sizeof console, NULL, NULL)) fail("No terminal could be attached");
  if (!CreateProcessW(NULL, wide, NULL, NULL, FALSE, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED, NULL, NULL, &startup.StartupInfo, &process)) fail("The program could not start");
  AssignProcessToJobObject(job, process.hProcess);
  ResumeThread(process.hThread);

  stop_event = CreateEventW(NULL, TRUE, FALSE, NULL);
  CreateThread(NULL, 0, read_editor, NULL, 0, NULL);
  CreateThread(NULL, 0, write_program, NULL, 0, NULL);
  HANDLE output = CreateThread(NULL, 0, read_program, NULL, 0, NULL);

  HANDLE ends[2] = { process.hProcess, stop_event };
  WaitForMultipleObjects(2, ends, FALSE, INFINITE);
  /* Closing the console tells its programs to end and sends the rest of the output,
     for which some versions of Windows wait, so it has a thread of its own. */
  HANDLE closing = CreateThread(NULL, 0, close_thread, NULL, 0, NULL);
  WaitForSingleObject(closing, GRACE_MS);
  DWORD code = 1;
  int ended = WaitForSingleObject(process.hProcess, GRACE_MS) == WAIT_OBJECT_0 && GetExitCodeProcess(process.hProcess, &code);
  TerminateJobObject(job, 1);
  /* The rest of the output can take any time when the editor is slow. Only a
     stop, which needs no output any more, ends the wait. */
  HANDLE rest[2] = { output, stop_event };
  WaitForMultipleObjects(2, rest, FALSE, INFINITE);
  WaitForSingleObject(output, GRACE_MS);
  char number[32];
  snprintf(number, sizeof number, "%ld", ended ? (long)code : 1L);
  send_message('E', number, strlen(number));
  ExitProcess(0);
}

#else
/* ----------------------------------------------------------- macOS and Linux */

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

/* Quiet time after the end of the program that counts as the end of its output. */
#define QUIET_MS 150
/* The kernel keeps far less than this. More output comes from a program that was
   left in the background and may never stop. */
#define AFTER_END_LIMIT (1024 * 1024)

static int in_fd, out_fd, master = -1, child_pipe[2];
static pid_t child;
static Queue to_editor, to_program;

/* Writes what fits now. Returns 0 when the other side is gone. */
static int flush_queue(Queue *q, int fd) {
  while (waiting(q)) {
    size_t length = waiting(q);
    ssize_t n = write(fd, q->data + q->at, length > CHUNK ? CHUNK : length);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return 1;
    if (n <= 0) return 0;
    q->at += (size_t)n;
  }
  return 1;
}

static void send_message(char type, const char *data, size_t length) {
  char head[5];
  put_head(head, type, length);
  append(&to_editor, head, 5);
  append(&to_editor, data, length);
}

static void fail(const char *text, int error) {
  char message[512];
  snprintf(message, sizeof message, "%s: %s", text, strerror(error));
  send_message('F', message, strlen(message));
  fcntl(out_fd, F_SETFL, fcntl(out_fd, F_GETFL) & ~O_NONBLOCK);
  flush_queue(&to_editor, out_fd);
  exit(69);
}

static long long now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static void on_child(int signal_number) {
  int saved = errno;
  (void)signal_number;
  if (write(child_pipe[1], "", 1) < 0) { /* the pipe is full, so the loop wakes up anyway */ }
  errno = saved;
}

static void set_size(int fd, int rows, int cols) {
  struct winsize size;
  memset(&size, 0, sizeof size);
  size.ws_row = (unsigned short)rows;
  size.ws_col = (unsigned short)cols;
  ioctl(fd, TIOCSWINSZ, &size);
}

static void start_program(char *body, size_t length) {
  Reader r = { body, length, 0 };
  int rows = next_number(&r);
  int cols = next_number(&r);
  char **arguments = checked(calloc(length / 4 + 2, sizeof *arguments));
  for (size_t i = 0; (arguments[i] = next_string(&r)) != NULL; i++);
  if (!arguments[0]) exit(72);

  master = posix_openpt(O_RDWR | O_NOCTTY);
  if (master < 0 || grantpt(master) || unlockpt(master)) fail("No terminal could be opened", errno);
  const char *name = ptsname(master);
  int slave = name ? open(name, O_RDWR | O_NOCTTY) : -1;
  if (slave < 0) fail("No terminal could be opened", errno);
  fcntl(master, F_SETFD, FD_CLOEXEC);
  fcntl(master, F_SETFL, O_NONBLOCK);
  struct termios modes;
  if (tcgetattr(slave, &modes) == 0) {
    /* Backspace must remove a whole UTF-8 character when a line is typed. */
    modes.c_iflag |= IUTF8;
    modes.c_cc[VERASE] = 0x7f;
    tcsetattr(slave, TCSANOW, &modes);
  }
  set_size(slave, rows, cols);

  /* This pipe closes by itself when the program starts, or carries the error. */
  int started[2];
  if (pipe(started)) fail("The program could not start", errno);
  fcntl(started[0], F_SETFD, FD_CLOEXEC);
  fcntl(started[1], F_SETFD, FD_CLOEXEC);
  child = fork();
  if (child < 0) fail("The program could not start", errno);
  if (child == 0) {
    setsid();
    ioctl(slave, TIOCSCTTY, 0);
    for (int fd = 0; fd < 3; fd++) dup2(slave, fd);
    if (slave > 2) close(slave);
    signal(SIGPIPE, SIG_DFL);
    signal(SIGCHLD, SIG_DFL);
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    execvp(arguments[0], arguments);
    int error = errno;
    if (write(started[1], &error, sizeof error) < 0) { /* nothing else can be done */ }
    _exit(127);
  }
  close(slave);
  close(started[1]);
  int error = 0;
  ssize_t n;
  while ((n = read(started[0], &error, sizeof error)) < 0 && errno == EINTR);
  close(started[0]);
  if (n == (ssize_t)sizeof error) fail(arguments[0], error);
}

/* The process group in the foreground when the program was hung up. Afterwards the
   terminal does not tell it any more when the shell has ended before its command. */
static pid_t hung_group;

static void signal_group(pid_t group, int signal_number) {
  if (group > 1 && group != child) kill(-group, signal_number);
}

/* Sends a signal to the program's process group and to the one in the foreground,
   which is another one when an interactive shell runs a command. */
static void signal_all(int signal_number) {
  pid_t front = master >= 0 ? tcgetpgrp(master) : -1;
  kill(-child, signal_number);
  signal_group(front, signal_number);
  if (front != hung_group) signal_group(hung_group, signal_number);
}

static void hang_up(void) {
  hung_group = master >= 0 ? tcgetpgrp(master) : -1;
  signal_all(SIGHUP);
  signal_all(SIGCONT);
}

static int groups_ended(void) {
  return kill(-child, 0) < 0 && (hung_group <= 1 || kill(-hung_group, 0) < 0);
}

/* The signal that the terminal makes of a key now, or 0. In raw mode there is none. */
static int signal_of_key(char key) {
  struct termios modes;
  if (tcgetattr(master, &modes) || !(modes.c_lflag & ISIG) || (cc_t)key == (cc_t)_POSIX_VDISABLE) return 0;
  if ((cc_t)key == modes.c_cc[VINTR]) return SIGINT;
  if ((cc_t)key == modes.c_cc[VQUIT]) return SIGQUIT;
  return (cc_t)key == modes.c_cc[VSUSP] ? SIGTSTP : 0;
}

static void take_input(const char *data, size_t length) {
  if (length == 1 && waiting(&to_program)) {
    /* Keys that came in the same read as this one are still in the queue, although
       the terminal has room for them. They go first, as if typed one by one. */
    flush_queue(&to_program, master);
    /* What is left does not fit: the program does not read, for example a large paste.
       Ctrl+C must work then too, so it skips the queue, but only where the terminal
       itself would make a signal of it and drop the input. In raw mode it is a key
       like any other, and the input before it must stay. */
    int signal_number = waiting(&to_program) ? signal_of_key(data[0]) : 0;
    pid_t front = signal_number ? tcgetpgrp(master) : -1;
    if (front > 1) {
      to_program.at = to_program.length = 0;
      kill(-front, signal_number);
      return;
    }
  }
  if (waiting(&to_program) < MAX_INPUT_QUEUE) append(&to_program, data, length);
}

int main(int argc, char **argv) {
  pid_t editor = argc > 1 ? (pid_t)strtol(argv[1], NULL, 10) : getppid();
  Queue from_editor = { 0 };
  static char data[CHUNK];
  long long stop_at = 0, ended_at = 0;
  size_t after_end = 0;
  int editor_gone = 0, output_ended = 0, ended = 0, killed = 0, status = 0;

  /* Away from 0 to 2, which become the terminal in the child. */
  in_fd = fcntl(0, F_DUPFD_CLOEXEC, 10);
  out_fd = fcntl(1, F_DUPFD_CLOEXEC, 10);
  fcntl(in_fd, F_SETFL, fcntl(in_fd, F_GETFL) | O_NONBLOCK);
  fcntl(out_fd, F_SETFL, fcntl(out_fd, F_GETFL) | O_NONBLOCK);
  if (pipe(child_pipe)) exit(70);
  for (int i = 0; i < 2; i++) {
    fcntl(child_pipe[i], F_SETFD, FD_CLOEXEC);
    fcntl(child_pipe[i], F_SETFL, O_NONBLOCK);
  }
  signal(SIGPIPE, SIG_IGN);
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = on_child;
  action.sa_flags = SA_RESTART | SA_NOCLDSTOP;
  sigaction(SIGCHLD, &action, NULL);

  for (;;) {
    long long now = now_ms();
    if (!editor_gone && getppid() != editor) editor_gone = 1;
    if (editor_gone) {
      if (!child) exit(71);
      to_editor.at = to_editor.length = 0;
      if (!stop_at) {
        stop_at = now;
        hang_up();
      }
    }
    /* Programs get a moment to clean up after the hangup. */
    if (stop_at && !killed && now - stop_at >= GRACE_MS) {
      killed = 1;
      signal_all(SIGKILL);
    }
    if (ended) {
      int quiet = now - ended_at >= QUIET_MS && !waiting(&to_editor);
      int group_ended = !stop_at || killed || groups_ended();
      if ((output_ended || quiet || after_end > AFTER_END_LIMIT) && group_ended) break;
    }

    struct pollfd fds[4] = {
      { in_fd, (short)(!editor_gone ? POLLIN : 0), 0 },
      { out_fd, (short)(waiting(&to_editor) ? POLLOUT : 0), 0 },
      { child_pipe[0], POLLIN, 0 },
      { master, 0, 0 },
    };
    if (!fds[0].events) fds[0].fd = -1;
    if (!fds[1].events) fds[1].fd = -1;
    if (master < 0 || output_ended) fds[3].fd = -1;
    else {
      /* Nothing is read from the program while the editor is behind. */
      if (!waiting(&to_editor)) fds[3].events |= POLLIN;
      if (waiting(&to_program) && !ended) fds[3].events |= POLLOUT;
      /* Without events poll would still report a hangup, and the loop would spin. */
      if (!fds[3].events) fds[3].fd = -1;
    }
    if (poll(fds, 4, ended || stop_at ? 20 : 500) < 0 && errno != EINTR) exit(70);

    if (fds[2].revents) {
      while (read(child_pipe[0], data, sizeof data) > 0);
      if (child && !ended && waitpid(child, &status, WNOHANG) == child) {
        ended = 1;
        ended_at = now_ms();
      }
    }
    if (fds[1].fd >= 0 && fds[1].revents && !flush_queue(&to_editor, out_fd)) editor_gone = 1;

    if (fds[0].fd >= 0 && fds[0].revents) {
      ssize_t n = read(in_fd, data, sizeof data);
      if (n == 0 || (n < 0 && errno != EAGAIN && errno != EINTR)) editor_gone = 1;
      if (n > 0) append(&from_editor, data, (size_t)n);
      while (waiting(&from_editor) >= 4) {
        char *message = from_editor.data + from_editor.at;
        size_t length = number_at((unsigned char *)message);
        if (!length || length > MAX_MESSAGE) {
          /* Not the protocol. The program must not stay behind, so it is ended first. */
          editor_gone = 1;
          break;
        }
        if (waiting(&from_editor) < 4 + length) break;
        char type = message[4];
        char *body = message + 5;
        size_t size = length - 1;
        from_editor.at += 4 + length;
        if (type == 'S' && !child) start_program(body, size);
        if (!child || ended) continue;
        if (type == 'I') take_input(body, size);
        if (type == 'R' && size == 4) {
          const unsigned char *b = (const unsigned char *)body;
          set_size(master, b[0] | b[1] << 8, b[2] | b[3] << 8);
        }
        if (type == 'X' && !stop_at) {
          stop_at = now_ms();
          hang_up();
        }
      }
    }
    if (master < 0 || output_ended) continue;
    if (!ended && !flush_queue(&to_program, master)) to_program.at = to_program.length = 0;
    if (waiting(&to_editor)) continue;
    ssize_t n = read(master, data, sizeof data);
    if (n > 0) {
      if (!editor_gone) {
        send_message('O', data, (size_t)n);
        if (!flush_queue(&to_editor, out_fd)) editor_gone = 1;
      }
      if (ended) {
        ended_at = now_ms();
        after_end += (size_t)n;
      }
    } else if (n == 0 || (errno != EAGAIN && errno != EINTR)) {
      /* Linux reports EIO, macOS the end of the file, when no program has the
         terminal open any more. The program itself can still be running. */
      output_ended = 1;
    }
  }
  if (editor_gone) exit(71);
  char number[32];
  snprintf(number, sizeof number, "%d", WIFSIGNALED(status) ? WTERMSIG(status) : WEXITSTATUS(status));
  send_message(WIFSIGNALED(status) ? 'K' : 'E', number, strlen(number));
  fcntl(out_fd, F_SETFL, fcntl(out_fd, F_GETFL) & ~O_NONBLOCK);
  flush_queue(&to_editor, out_fd);
  return 0;
}
#endif
