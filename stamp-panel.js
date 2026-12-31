// Runs after the build: writes a hash of the panel script into its built copy (MCP_PANEL_BUILD). The panel reports it
// in its heartbeat, so the server notices when After Effects still runs an older copy.
import * as crypto from 'crypto';
import * as fs from 'fs';

const file = new URL('./build/scripts/mcp-bridge-auto.jsx', import.meta.url);
const source = fs.readFileSync(file, 'utf8');
if (!source.includes('"@@PANEL_BUILD@@"')) throw new Error('MCP_PANEL_BUILD placeholder not found in ' + file.pathname);
// line endings differ between checkouts on Windows and Mac; the hash should not
const hash = crypto.createHash('md5').update(source.replace(/\r\n/g, '\n')).digest('hex').slice(0, 10);
fs.writeFileSync(file, source.replace('"@@PANEL_BUILD@@"', `"${hash}"`));
