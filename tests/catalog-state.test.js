const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../public/js/customer-page.js'),'utf8');
const catalog = source.slice(0, source.indexOf('function chooseGame('));

for (const [state, expected] of [['empty','No games available'],['error','Could not load games'],['active','Demo Game']]) {
  test('Home and Games both show the ' + state + ' catalog state', async () => {
    const nodes = new Map();
    const document = {
      createElement: () => ({setAttribute() {}}),
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, {
          querySelectorAll: () => [],
          replaceChildren(child) { this.innerHTML = child.textContent; }
        });
        return nodes.get(id);
      }
    };
    const games = state === 'active' ? [{id:1,name:'Demo Game'}] : [];
    const fetch = async () => ({ok:state !== 'error', json:async () => ({games,packages:[]})});
    await vm.runInNewContext(catalog + '\nloadCatalog()', {document,fetch});
    for (const id of ['games','homeGames']) assert.ok(nodes.get(id).innerHTML.includes(expected), id);
  });
}
