import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
test('initial account load does not request health checks for unrelated hosts',async()=>{
 const source=await fs.readFile(new URL('./CodexMobileApp.tsx',import.meta.url),'utf8');
 const bootstrap=source.split('async function loadServersAndProfiles() {')[1].split('async function loadProfiles(')[0];
 assert.ok(bootstrap.includes('await loadServers()'));
 assert.ok(bootstrap.indexOf('await loadProfiles(')<bootstrap.indexOf('void loadServers()'));
 assert.ok(bootstrap.includes('loaded.selectedServerId !== LOCAL_SERVER_ID'));
 const registryRead=source.split('async function loadServers()')[1].split('async function loadServersAndProfiles()')[0];
 assert.ok(registryRead.includes("'/api/codex/servers'"));
 assert.ok(!registryRead.includes('refresh=1'));
 const reconnect=source.split('async function refreshSelectedServer()')[1].split('function handleProfileChange(')[0];
 assert.ok(reconnect.includes('/connect'));
});
