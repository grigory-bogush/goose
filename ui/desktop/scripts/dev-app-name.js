#!/usr/bin/env node
// Dev mode runs the stock Electron.app from node_modules, so macOS shows "Electron" in the Dock, the menu bar
// and Cmd+Tab. This renames that bundle to "Goose Dev" (CFBundleName / CFBundleDisplayName) and re-signs it
// ad hoc, since editing Info.plist breaks its signature. Idempotent; does nothing off macOS.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const NAME = 'Goose Dev';

if (process.platform !== 'darwin') process.exit(0);

let electronBin;
try {
  electronBin = require('electron'); // the path of the Electron executable
} catch {
  process.exit(0);
}
const appEnd = electronBin.indexOf('.app/');
if (appEnd < 0) process.exit(0);
const appDir = electronBin.slice(0, appEnd + 4);
const plist = path.join(appDir, 'Contents', 'Info.plist');
if (!fs.existsSync(plist)) process.exit(0);

const read = (key) => {
  try {
    return execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plist])
      .toString()
      .trim();
  } catch {
    return null;
  }
};
const write = (key, value) => {
  const cmd = read(key) === null ? `Add :${key} string ${value}` : `Set :${key} ${value}`;
  execFileSync('/usr/libexec/PlistBuddy', ['-c', cmd, plist]);
};

// Done only if the signature is still valid too: a re-sign that failed last time would leave an app macOS kills.
const signatureValid = () => {
  try {
    execFileSync('codesign', ['--verify', appDir], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
if (read('CFBundleName') === NAME && read('CFBundleDisplayName') === NAME && signatureValid()) {
  process.exit(0);
}

write('CFBundleName', NAME);
write('CFBundleDisplayName', NAME);
execFileSync('codesign', ['--force', '--deep', '--sign', '-', appDir], { stdio: 'ignore' });
// Let Launch Services pick up the new name.
const now = new Date();
fs.utimesSync(appDir, now, now);
console.log(`[dev-app-name] ${appDir} is now "${NAME}"`);
