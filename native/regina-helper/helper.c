/*
 * Runs one REXX program with Regina and forwards its host commands to the editor.
 *
 *   ispf-rexx <full path of the Regina library> <process id of the editor>
 *
 * The library is loaded at run time, so this program can be built for every
 * platform without Regina being installed on the build machine.
 *
 * Protocol: every message is a 4-byte little-endian length, one type byte and a
 * body. A body is a list of strings, each with its own 4-byte length. Strings are
 * raw bytes, so any REXX value passes through unchanged.
 *
 *   editor -> helper   S name, source, args, default environment, environment...
 *                      X the same                run it restricted, see below
 *                      G name...                 read variables for a command
 *                      N                         list all variables for a command
 *                      R rc, name, value...      finish the command
 *                      L text                    answer to a PULL
 *   helper -> editor   C environment, command, N run a host command; the N says that this
 *                                                helper knows the message N
 *                      V present, value...       answer to G (present is 1 or 0)
 *                      A name, value...          answer to N
 *                      O text / T text           SAY and TRACE output
 *                      P                         PULL wants a line
 *                      D start code, rc, result  the program ended
 *                      E text                    Regina could not be used
 *
 * Restricted programs. X is for programs that a CLIST calls: they must not reach the system
 * shell. It is a message of its own so that a helper that does not know it ends with an error.
 * Regina itself does the refusing, with RXRESTRICTED in the call type. From its sources
 * (3.6 and 3.9.7) and README_SAFE, these end with error 95:
 *
 *   - commands for its own environments: SYSTEM, COMMAND, CMD, PATH, ENVIRONMENT,
 *     OS2ENVIRONMENT, REXX and REGINA. Our environments work as always. An environment
 *     that nobody knows is no error 95, but it runs nothing either;
 *   - POPEN;
 *   - calling external functions and routines, which could be other REXX files or programs,
 *     and RXFUNCADD and RXFUNCDEFINE, which load libraries;
 *   - LINEOUT and CHAROUT, also to standard output, and STREAM(name, 'C', 'OPEN ...')
 *     for WRITE and BOTH, which is also what OPEN alone means;
 *   - setting a variable of the environment with VALUE(name, value, 'ENVIRONMENT');
 *   - STORAGE; from later versions also FREESPACE, IMPORT and EXPORT.
 *
 * It is not a sandbox for files. Reading them works, and Regina forgets some old ways to
 * change them or the process: STREAM commands WRITE, APPEND, UPDATE and CREATE without OPEN
 * (they can create or empty a file), WRITECH and WRITELN after OPTIONS AREXX_BIFS, PUTENV,
 * CHDIR and FORK. None of these starts a program or a shell.
 */
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#define dup _dup
#define dup2 _dup2
#define read _read
#define write _write
#define open _open
#define O_RDONLY _O_RDONLY
#define NULL_DEVICE "NUL"
#else
#include <dlfcn.h>
#include <fcntl.h>
#include <pthread.h>
#include <unistd.h>
#define APIENTRY
#define NULL_DEVICE "/dev/null"
#endif

/* The parts of Regina's public SAA interface that are used here (rexxsaa.h). */
typedef unsigned long rx_ulong;
typedef struct { rx_ulong strlength; char *strptr; } RxString;
typedef struct { const char *name; long code; } RxExit;
typedef struct RxVar {
  struct RxVar *next;
  RxString name, value;
  rx_ulong namelen, valuelen;
  unsigned char code, ret;
} RxVar;
typedef rx_ulong (APIENTRY *SubcomHandler)(RxString *, unsigned short *, RxString *);
typedef long (APIENTRY *ExitHandler)(long, long, unsigned char *);

static rx_ulong (APIENTRY *p_start)(long, RxString *, const char *, RxString *, const char *, long, RxExit *, short *, RxString *);
static rx_ulong (APIENTRY *p_subcom)(const char *, SubcomHandler, unsigned char *);
static rx_ulong (APIENTRY *p_exit)(const char *, ExitHandler, unsigned char *);
static rx_ulong (APIENTRY *p_pool)(RxVar *);
static void *(APIENTRY *p_alloc)(rx_ulong);
static rx_ulong (APIENTRY *p_free)(void *);

enum { SHV_DROP = 5, SHV_SET = 3, SHV_FETCH = 4, SHV_NEXT = 6 };
/* In the answer to SHV_NEXT: there was no further variable. */
enum { SHV_LAST = 0x02 };
enum { CALL_COMMAND = 0, CALL_RESTRICTED = 256 };
enum { EXIT_SIO = 5, SIO_SAY = 1, SIO_TRACE = 2, SIO_PULL = 3, SIO_DEBUG = 4 };

static int in_fd, out_fd;

/* ---------------------------------------------------------------- messages */

typedef struct { char *data; size_t length, capacity; } Buffer;
typedef struct { char type; char *data; size_t length, at; } Message;

static void *checked(void *p) {
  if (!p) exit(70);
  return p;
}

static void add(Buffer *b, const char *data, size_t length) {
  if (b->length + length + 4 > b->capacity) {
    b->capacity = (b->length + length + 4) * 2;
    b->data = checked(realloc(b->data, b->capacity));
  }
  for (int i = 0; i < 4; i++) b->data[b->length++] = (char)((length >> (8 * i)) & 0xff);
  if (length) memcpy(b->data + b->length, data, length);
  b->length += length;
}

static void write_all(const char *data, size_t length) {
  while (length) {
    long n = (long)write(out_fd, data, (unsigned)(length > 65536 ? 65536 : length));
    if (n <= 0) exit(71); /* the editor has gone away */
    data += n;
    length -= (size_t)n;
  }
}

static void send_message(char type, Buffer *b) {
  size_t n = b->length + 1;
  char head[5] = { (char)(n & 0xff), (char)((n >> 8) & 0xff), (char)((n >> 16) & 0xff), (char)((n >> 24) & 0xff), type };
  write_all(head, 5);
  write_all(b->data, b->length);
  free(b->data);
  memset(b, 0, sizeof *b);
}

static void read_all(char *data, size_t length) {
  while (length) {
    long n = (long)read(in_fd, data, (unsigned)(length > 65536 ? 65536 : length));
#ifndef _WIN32
    if (n < 0) continue; /* interrupted by the halt signal */
#endif
    if (n <= 0) exit(71);
    data += n;
    length -= (size_t)n;
  }
}

static Message receive(void) {
  unsigned char head[4];
  Message m = { 0 };
  read_all((char *)head, 4);
  m.length = (size_t)head[0] | (size_t)head[1] << 8 | (size_t)head[2] << 16 | (size_t)head[3] << 24;
  if (!m.length) exit(72);
  m.data = checked(malloc(m.length));
  read_all(m.data, m.length);
  m.type = m.data[0];
  m.at = 1;
  return m;
}

/* Takes the next string of a message. Returns 0 at the end. */
static int next(Message *m, RxString *s) {
  if (m->at + 4 > m->length) return 0;
  const unsigned char *p = (const unsigned char *)m->data + m->at;
  size_t n = (size_t)p[0] | (size_t)p[1] << 8 | (size_t)p[2] << 16 | (size_t)p[3] << 24;
  m->at += 4;
  if (n > m->length - m->at) exit(72);
  s->strptr = m->data + m->at;
  s->strlength = (rx_ulong)n;
  m->at += n;
  return 1;
}

static char *text_of(RxString s) {
  char *t = checked(malloc(s.strlength + 1));
  memcpy(t, s.strptr, s.strlength);
  t[s.strlength] = 0;
  return t;
}

/* ---------------------------------------------------------- Regina handlers */

static void send_variables(Message *request) {
  Buffer out = { 0 };
  RxString name;
  while (next(request, &name)) {
    RxVar v;
    memset(&v, 0, sizeof v);
    v.name = name;
    v.namelen = name.strlength;
    v.code = SHV_FETCH;
    p_pool(&v);
    /* 0x01 means the variable has no value; 0x80 and up are errors. */
    int present = !(v.ret & 0x01) && v.ret < 0x08;
    add(&out, present ? "1" : "0", 1);
    add(&out, present ? v.value.strptr : "", present ? v.value.strlength : 0);
    if (v.value.strptr) p_free(v.value.strptr);
  }
  send_message('V', &out);
}

/* The editor refuses a message of more than 64 MB, and would stop the program. */
#define MAX_LIST ((size_t)32 * 1024 * 1024)

/* All variables of the current PROCEDURE that ISPF can use: up to 8 characters and no stem. */
static void send_all_variables(void) {
  Buffer out = { 0 };
  RxVar v;
  /* Any fetch makes Regina begin the list again, also when the last one was not read to its end. */
  memset(&v, 0, sizeof v);
  v.name.strptr = "RC";
  v.name.strlength = v.namelen = 2;
  v.code = SHV_FETCH;
  p_pool(&v);
  if (v.value.strptr) p_free(v.value.strptr);
  for (;;) {
    /* Without buffers of ours Regina allocates the name and the value. */
    memset(&v, 0, sizeof v);
    v.code = SHV_NEXT;
    p_pool(&v);
    if ((v.ret & SHV_LAST) || v.ret >= 0x08) break;
    size_t size = v.value.strptr ? v.value.strlength : 0;
    if (v.name.strptr && v.name.strlength <= 8 && !memchr(v.name.strptr, '.', v.name.strlength)
        && size < MAX_LIST && out.length + size < MAX_LIST) {
      add(&out, v.name.strptr, v.name.strlength);
      add(&out, size ? v.value.strptr : "", size);
    }
    if (v.name.strptr) p_free(v.name.strptr);
    if (v.value.strptr) p_free(v.value.strptr);
  }
  send_message('A', &out);
}

static void set_return(RxString *ret, const char *text, size_t length) {
  /* Regina supplies a 256-byte buffer; longer values need its own allocator. */
  if (!ret->strptr || length >= 256) ret->strptr = p_alloc((rx_ulong)length + 1);
  if (!ret->strptr) return;
  memcpy(ret->strptr, text, length);
  ret->strptr[length] = 0;
  ret->strlength = (rx_ulong)length;
}

/* One handler for each environment, because Regina does not say which was used. */
#define MAX_ENVIRONMENTS 4
static char *environments[MAX_ENVIRONMENTS];

static rx_ulong host_command(int which, RxString *command, unsigned short *flags, RxString *ret) {
  Buffer out = { 0 };
  add(&out, environments[which], strlen(environments[which]));
  add(&out, command->strptr, command->strlength);
  add(&out, "N", 1);
  send_message('C', &out);
  for (;;) {
    Message m = receive();
    if (m.type == 'G') {
      send_variables(&m);
      free(m.data);
      continue;
    }
    if (m.type == 'N') {
      send_all_variables();
      free(m.data);
      continue;
    }
    if (m.type != 'R') exit(72);
    RxString rc, name, value;
    if (!next(&m, &rc)) exit(72);
    while (next(&m, &name) && next(&m, &value)) {
      RxVar v;
      memset(&v, 0, sizeof v);
      v.name = name;
      v.value = value;
      v.namelen = name.strlength;
      v.valuelen = value.strlength;
      v.code = SHV_SET;
      p_pool(&v);
    }
    /* Raise ERROR for any nonzero code, so SIGNAL ON ERROR works. */
    *flags = rc.strlength == 1 && rc.strptr[0] == '0' ? 0 : 1;
    set_return(ret, rc.strptr, rc.strlength);
    free(m.data);
    return 0;
  }
}

#define HANDLER(n) static rx_ulong APIENTRY handler##n(RxString *c, unsigned short *f, RxString *r) { return host_command(n, c, f, r); }
HANDLER(0) HANDLER(1) HANDLER(2) HANDLER(3)
static const SubcomHandler handlers[MAX_ENVIRONMENTS] = { handler0, handler1, handler2, handler3 };

static long APIENTRY sio_exit(long code, long sub, unsigned char *parm) {
  RxString *s = (RxString *)parm;
  Buffer out = { 0 };
  if (code != EXIT_SIO) return 1;
  if (sub == SIO_SAY || sub == SIO_TRACE) {
    add(&out, s->strptr ? s->strptr : "", s->strptr ? s->strlength : 0);
    send_message(sub == SIO_SAY ? 'O' : 'T', &out);
    return 0;
  }
  if (sub == SIO_PULL || sub == SIO_DEBUG) {
    RxString line = { 0, "" };
    send_message('P', &out);
    Message m = receive();
    if (m.type != 'L') exit(72);
    next(&m, &line);
    set_return(s, line.strptr, line.strlength);
    free(m.data);
    return 0;
  }
  return 1;
}

/* -------------------------------------------------------------------- start */

static void fail(const char *text) {
  Buffer out = { 0 };
  add(&out, text, strlen(text));
  send_message('E', &out);
  exit(69);
}

static void *symbol(void *library, const char *name) {
#ifdef _WIN32
  void *p = (void *)GetProcAddress((HMODULE)library, name);
#else
  void *p = dlsym(library, name);
#endif
  if (!p) fail("The Regina library does not have the SAA interface");
  return p;
}

/* A looping macro never reads its pipe, so it would not notice that the editor was
   killed. This thread does, and stops the macro with everything that it started. */
#ifdef _WIN32
static DWORD WINAPI watch_editor(void *process) {
  WaitForSingleObject((HANDLE)process, INFINITE);
  ExitProcess(71);
}
static void start_watch(const char *editor) {
  HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)strtoul(editor, NULL, 10));
  if (process) CreateThread(NULL, 0, watch_editor, process, 0, NULL);
}
#else
static pid_t editor_pid;
static void *watch_editor(void *unused) {
  while (getppid() == editor_pid) usleep(500000);
  if (getpgrp() == getpid()) kill(0, SIGKILL);
  _exit(71);
  return unused;
}
static void start_watch(const char *editor) {
  pthread_t thread;
  sigset_t all, old;
  editor_pid = (pid_t)strtol(editor, NULL, 10);
  /* The halt signal must reach the thread that runs REXX, not this one. */
  sigfillset(&all);
  pthread_sigmask(SIG_SETMASK, &all, &old);
  if (pthread_create(&thread, NULL, watch_editor, NULL) == 0) pthread_detach(thread);
  pthread_sigmask(SIG_SETMASK, &old, NULL);
}
#endif

static void on_interrupt(int signal_number) { (void)signal_number; }

int main(int argc, char **argv) {
#ifdef _WIN32
  _setmode(0, _O_BINARY);
  _setmode(1, _O_BINARY);
#endif
  /* Keep the protocol on private descriptors. Commands that the macro starts then
     cannot read it or write into it: their output goes to stderr. */
  in_fd = dup(0);
  out_fd = dup(1);
#ifdef _WIN32
  _setmode(in_fd, _O_BINARY);
  _setmode(out_fd, _O_BINARY);
  SetHandleInformation((HANDLE)_get_osfhandle(in_fd), HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation((HANDLE)_get_osfhandle(out_fd), HANDLE_FLAG_INHERIT, 0);
#else
  fcntl(in_fd, F_SETFD, FD_CLOEXEC);
  fcntl(out_fd, F_SETFD, FD_CLOEXEC);
#endif
  int null_fd = open(NULL_DEVICE, O_RDONLY);
  if (null_fd >= 0) dup2(null_fd, 0);
  dup2(2, 1);
  /* Regina turns SIGINT into a HALT condition only when a handler already exists. */
  signal(SIGINT, on_interrupt);

  if (argc < 2) fail("No Regina library was given");
  if (argc > 2) start_watch(argv[2]);
#ifdef _WIN32
  void *library = (void *)LoadLibraryExA(argv[1], NULL, LOAD_WITH_ALTERED_SEARCH_PATH);
  if (!library) fail("The Regina library could not be loaded");
#else
  void *library = dlopen(argv[1], RTLD_NOW | RTLD_GLOBAL);
  if (!library) fail(dlerror());
#endif
  *(void **)&p_start = symbol(library, "RexxStart");
  *(void **)&p_subcom = symbol(library, "RexxRegisterSubcomExe");
  *(void **)&p_exit = symbol(library, "RexxRegisterExitExe");
  *(void **)&p_pool = symbol(library, "RexxVariablePool");
  *(void **)&p_alloc = symbol(library, "RexxAllocateMemory");
  *(void **)&p_free = symbol(library, "RexxFreeMemory");

  Message m = receive();
  RxString name, source, args, initial, env;
  if ((m.type != 'S' && m.type != 'X') || !next(&m, &name) || !next(&m, &source) || !next(&m, &args) || !next(&m, &initial)) exit(72);
  for (int i = 0; i < MAX_ENVIRONMENTS && next(&m, &env); i++) {
    environments[i] = text_of(env);
    p_subcom(environments[i], handlers[i], NULL);
  }
  p_exit("ISPFSIO", sio_exit, NULL);

  RxExit exits[2] = { { "ISPFSIO", EXIT_SIO }, { NULL, 0 } };
  RxString instore[2] = { source, { 0, NULL } };
  RxString result = { 0, NULL };
  short rc = 0;
  /* A Regina that does not know the restricted mode refuses the call type and runs nothing. */
  long call_type = m.type == 'X' ? CALL_COMMAND | CALL_RESTRICTED : CALL_COMMAND;
  long status = (long)p_start(1, &args, text_of(name), instore, text_of(initial), call_type, exits, &rc, &result);

  Buffer out = { 0 };
  char number[32];
  /* On Windows long is 32 bits; the cast keeps negative error codes negative. */
  snprintf(number, sizeof number, "%ld", (long)(int32_t)status);
  add(&out, number, strlen(number));
  snprintf(number, sizeof number, "%d", rc);
  add(&out, number, strlen(number));
  add(&out, result.strptr ? result.strptr : "", result.strptr ? result.strlength : 0);
  fflush(NULL);
  send_message('D', &out);
  /* Leave without Regina's cleanup: the process is finished anyway. */
  _exit(0);
}
