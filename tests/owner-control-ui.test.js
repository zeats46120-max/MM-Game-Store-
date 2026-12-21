'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const adminJs = fs.readFileSync(path.join(__dirname, '../public/js/admin-page.js'), 'utf8');
const adminHtml = fs.readFileSync(path.join(__dirname, '../public/admin.html'), 'utf8');

function ownerConnectSource() {
  const start = adminJs.indexOf('async function connectOwnerControlCenter');
  const end = adminJs.indexOf("\ndocument.addEventListener('visibilitychange'", start);
  assert.notEqual(start, -1, 'Owner Control connect function must exist');
  assert.notEqual(end, -1, 'Owner Control reconnect listeners must follow connect function');
  return adminJs.slice(start, end);
}

test('Admin Owner Control requires a valid Admin session before local bridge access', () => {
  const source = ownerConnectSource();
  assert.match(source, /fetch\('\/api\/admin\/me'/);
  assert.match(source, /!session\.loggedIn/);
  assert.ok(source.indexOf("!session.loggedIn") < source.indexOf("const base='http://127.0.0.1:41737'"));
});

test('Admin Owner Control reads only the four allowlisted local bridge endpoints', () => {
  const source = ownerConnectSource();
  for (const endpoint of ['/api/owner/status', '/api/owner/approvals', '/api/owner/checkpoint', '/api/owner/recovery']) {
    assert.ok(source.includes("read('" + endpoint + "')"), 'Missing read-only endpoint ' + endpoint);
  }
  assert.match(source, /method:'GET',mode:'cors',credentials:'omit',cache:'no-store'/);
  assert.match(source, /connection\.readOnly!==true/);
  assert.match(source, /connection\.connected/);
  assert.doesNotMatch(source, /method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)['"]/);
});

test('Admin Owner Control refreshes periodically and reconnects after tab or network recovery', () => {
  const source = ownerConnectSource();
  assert.match(source, /setInterval\([\s\S]*?30000\)/);
  assert.match(adminJs, /document\.addEventListener\('visibilitychange'/);
  assert.match(adminJs, /window\.addEventListener\('online'/);
});

test('Admin approval links open the local inbox with the encoded request id', () => {
  const source = ownerConnectSource();
  assert.match(source, /http:\/\/127\.0\.0\.1:41738\/#/);
  assert.match(source, /encodeURIComponent\(item\.id\)/);
  assert.match(adminHtml, /id="ownerApprovalQueue"/);
  assert.match(adminHtml, /http:\/\/127\.0\.0\.1:41738\//);
});

test('Admin Owner Control never handles Owner access codes, signing keys, or approval tokens', () => {
  const source = ownerConnectSource();
  assert.doesNotMatch(source, /sessionToken|accessCode|privateKey|approvedToken|signature/);
  assert.match(adminHtml, /ဤ UI တွင် Approve \/ Reject လုပ်ဆောင်ချက်များ ပိတ်ထားသည်။/);
});
