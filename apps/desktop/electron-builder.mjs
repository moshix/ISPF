// Packaging for macOS, Linux and Windows. Used by build.sh in the project root.
import { readFileSync } from 'node:fs';

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const types = [
  { ext: ['jcl'], name: 'JCL Source', mimeType: 'text/x-jcl' },
  { ext: ['rexx', 'rex', 'exec'], name: 'REXX Program', mimeType: 'text/x-rexx' },
  { ext: ['cbl', 'cob', 'cpy'], name: 'COBOL Source', mimeType: 'text/x-cobol' },
];

export default {
  appId: 'org.ispf-editor.desktop',
  productName: 'ISPF Editor',
  copyright: 'ISPF Editor',
  electronVersion: read('../../node_modules/electron/package.json').version,
  extraMetadata: { name: 'ispf-editor', version: read('../../package.json').version, author: { name: 'ISPF Editor', email: 'noreply@localhost' }, homepage: 'http://localhost' },
  // build.sh moves the finished packages from here to bin/.
  directories: { output: '../../bin/.build', buildResources: 'build' },
  files: ['package.json', 'dist/*.{mjs,cjs,js,html,css,png}', '!**/node_modules/**'],
  asar: true,
  // Native modules are not used, so there is nothing to rebuild.
  npmRebuild: false,
  publish: null,
  artifactName: '${name}-${version}-${os}-${arch}.${ext}',
  // The REXX and terminal helpers are programs of their own, so they cannot be inside the asar archive.
  extraResources: [{ from: 'dist/native/${os}-${arch}', to: 'native' }],
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
  },
  mac: {
    category: 'public.app-category.developer-tools',
    icon: 'dist/icons/icon.icns',
    target: ['dmg', 'zip'],
    // "-" is an ad-hoc signature: no certificate, but arm64 Macs refuse to start a program without one.
    identity: '-',
    hardenedRuntime: false,
    gatekeeperAssess: false,
    notarize: false,
    // Alternate: offered under "Open With", never taken as the default.
    fileAssociations: types.map(({ ext, name }) => ({ ext, name, role: 'Editor', rank: 'Alternate' })),
  },
  dmg: { sign: false },
  linux: {
    category: 'Development',
    icon: 'dist/icons/png',
    executableName: 'ispf-editor',
    syncDesktopName: true,
    synopsis: 'ISPF-style editor for local files',
    target: ['AppImage', 'deb', 'tar.gz'],
    fileAssociations: types,
  },
  deb: { maintainer: 'ISPF Editor <noreply@localhost>' },
  win: {
    icon: 'dist/icons/icon.ico',
    target: ['nsis', 'portable', 'zip'],
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    artifactName: '${name}-${version}-${os}-${arch}-setup.${ext}',
    // File types are registered there, because the built-in way would make this the default editor.
    include: 'build/installer.nsh',
  },
  portable: { artifactName: '${name}-${version}-${os}-${arch}-portable.${ext}' },
};
