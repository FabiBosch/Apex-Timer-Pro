// electron-builder Hook (afterAllArtifactBuild):
// Kopiert die fertigen Installationsdateien (Setup-.exe) aus dist/ in den Ordner Install/.
const fs = require('fs');
const path = require('path');

module.exports = async function copyInstaller(buildResult) {
  const installDir = path.join(__dirname, 'Install');
  fs.mkdirSync(installDir, { recursive: true });

  for (const artifact of buildResult.artifactPaths) {
    if (!artifact.toLowerCase().endsWith('.exe')) continue;
    const target = path.join(installDir, path.basename(artifact));
    fs.copyFileSync(artifact, target);
    console.log(`  • Installationsdatei kopiert: ${path.relative(__dirname, target)}`);
  }

  return [];
};
