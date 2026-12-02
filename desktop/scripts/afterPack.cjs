// electron-builder deliberately excludes `node_modules` from extraResources
// (its file walker skips them everywhere). Our backend ships as unpacked
// resources and needs its production dependencies on disk, so we copy them in
// here — after the app is packed, before the installer is assembled.

const fs = require("node:fs");
const path = require("node:path");

exports.default = async function afterPack(context) {
  const desktop = path.resolve(__dirname, "..");
  const src = path.join(desktop, "staged", "server", "node_modules");
  const dest = path.join(context.appOutDir, "resources", "server", "node_modules");

  if (!fs.existsSync(src)) {
    throw new Error(`afterPack: staged node_modules not found at ${src}. Run "npm run stage" first.`);
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true });

  const count = fs.readdirSync(dest).length;
  console.log(`  • afterPack: copied backend node_modules (${count} entries) -> resources/server/node_modules`);
};
