// install-bridge.js
// Script to install the After Effects MCP Bridge to the ScriptUI Panels folder
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

// ES Modules replacement for __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Detect platform
const isMac = process.platform === 'darwin';
const isWindows = process.platform === 'win32';

// Folder that holds the After Effects installations
const appsRoot = isMac ? '/Applications' : 'C:\\Program Files\\Adobe';

// Find every "Adobe After Effects ..." folder: release versions (newest year first), then Beta
function findInstallations() {
  let names = [];
  try {
    names = fs.readdirSync(appsRoot).filter(n => n.startsWith('Adobe After Effects'));
  } catch {
    return [];
  }
  const year = n => parseInt((n.match(/(\d{4})/) || [])[1] || '0', 10);
  const isBeta = n => /beta/i.test(n);
  names.sort((a, b) => (isBeta(a) - isBeta(b)) || (year(b) - year(a)) || a.localeCompare(b));
  return names
    .map(n => path.join(appsRoot, n))
    .filter(p => fs.statSync(p).isDirectory());
}

// AE_PATH overrides detection, e.g. AE_PATH="/Applications/Adobe After Effects (Beta)"
let afterEffectsPath = null;
if (process.env.AE_PATH) {
  if (!fs.existsSync(process.env.AE_PATH)) {
    console.error(`Error: AE_PATH does not exist: ${process.env.AE_PATH}`);
    process.exit(1);
  }
  afterEffectsPath = process.env.AE_PATH;
} else {
  const found = findInstallations();
  afterEffectsPath = found[0] || null;
  if (found.length > 1) {
    console.log('Found several After Effects installations:');
    found.forEach(p => console.log(`  ${p}`));
    console.log(`Using ${afterEffectsPath}. Set AE_PATH to choose another.`);
  }
}

if (!afterEffectsPath) {
  console.error('Error: Could not find After Effects installation.');
  console.error('Please manually copy the bridge script to your After Effects ScriptUI Panels folder.');
  console.error('Source: build/scripts/mcp-bridge-auto.jsx');
  console.error('Or set AE_PATH to the After Effects folder and run again.');
  if (isMac) {
    console.error('Target: /Applications/Adobe After Effects [VERSION]/Scripts/ScriptUI Panels/');
  } else {
    console.error('Target: C:\\Program Files\\Adobe\\Adobe After Effects [VERSION]\\Support Files\\Scripts\\ScriptUI Panels\\');
  }
  process.exit(1);
}

// Define source and destination paths
const sourceScript = path.join(__dirname, 'build', 'scripts', 'mcp-bridge-auto.jsx');
const destinationFolder = isMac
  ? path.join(afterEffectsPath, 'Scripts', 'ScriptUI Panels')
  : path.join(afterEffectsPath, 'Support Files', 'Scripts', 'ScriptUI Panels');
const destinationScript = path.join(destinationFolder, 'mcp-bridge-auto.jsx');

// Ensure source script exists
if (!fs.existsSync(sourceScript)) {
  console.error(`Error: Source script not found at ${sourceScript}`);
  console.error('Please run "npm run build" first to generate the script.');
  process.exit(1);
}

// Create destination folder if it doesn't exist
if (!fs.existsSync(destinationFolder)) {
  try {
    fs.mkdirSync(destinationFolder, { recursive: true });
  } catch (error) {
    console.error(`Error creating destination folder: ${error.message}`);
    console.error('You may need administrative privileges to install the script.');
    process.exit(1);
  }
}

// Copy the script
try {
  console.log(`Installing bridge script to ${destinationScript}...`);

  if (isMac) {
    // On Mac, try direct copy first, then sudo if needed
    try {
      fs.copyFileSync(sourceScript, destinationScript);
    } catch {
      // If direct copy fails, try with sudo
      execSync(`sudo cp "${sourceScript}" "${destinationScript}"`, { stdio: 'inherit' });
    }
  } else {
    // Try to use PowerShell with elevated privileges on Windows
    const command = `
      Start-Process PowerShell -Verb RunAs -ArgumentList "-Command Copy-Item -Path '${sourceScript.replace(/\\/g, '\\\\')}' -Destination '${destinationScript.replace(/\\/g, '\\\\')}' -Force"
    `;
    execSync(`powershell -Command "${command}"`, { stdio: 'inherit' });
  }

  console.log('Bridge script installed successfully!');
  console.log('\nImportant next steps:');
  console.log('1. Open After Effects');
  if (isMac) {
    console.log('2. Go to After Effects > Settings > Scripting & Expressions');
  } else {
    console.log('2. Go to Edit > Preferences > Scripting & Expressions');
  }
  console.log('3. Enable "Allow Scripts to Write Files and Access Network"');
  console.log('4. Restart After Effects');
  console.log('5. Open the bridge panel: Window > mcp-bridge-auto.jsx');
} catch (error) {
  console.error(`Error installing script: ${error.message}`);
  console.error('\nPlease try manual installation:');
  console.error(`1. Copy: ${sourceScript}`);
  console.error(`2. To: ${destinationScript}`);
  if (isMac) {
    console.error('3. You may need to run with sudo or copy manually via Finder');
  } else {
    console.error('3. You may need to run as administrator or use File Explorer with admin rights');
  }
  process.exit(1);
} 