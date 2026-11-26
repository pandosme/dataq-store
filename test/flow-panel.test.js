import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const common = readFileSync(new URL('../grafana/common.js', import.meta.url), 'utf8');
const flow = readFileSync(new URL('../grafana/flow-panel.js', import.meta.url), 'utf8');
const render = new Function('context', `${common}
const BIRTH_ANY = '"bx":{"$exists":true}';
const DEATH_ANY = '"$expr":{"$literal":true}';
${flow}`);

test('Flow displays paths and its birth and death area tools remain usable', () => {
  const handlers = {};
  const updates = [];
  const chart = {
    getWidth: () => 800, getHeight: () => 600,
    off: () => {}, on: (name, handler) => { handlers[name] = handler; }, dispatchAction: () => {},
  };
  const variables = { '$alpha': '0.7', '${birthArea:raw}': '"bx":{"$exists":true}',
    '${deathArea:raw}': '"$expr":{"$literal":true}' };
  const fields = [
    { name: 'class', values: ['Car'] },
    { name: 'path', values: [[{ x: 10, y: 20 }, { x: 30, y: 40 }]] },
  ];
  const option = render({ panel: { chart, data: { series: [{ fields }] } },
    grafana: { replaceVariables: (key) => variables[key], locationService: {
      partial: (values, replace) => updates.push({ values, replace }),
    } } });

  assert.deepEqual(option.series[0].data[0].coords, [[10, 20], [30, 40]]);
  assert.equal(option.toolbox.feature.myBirth.show, true);
  assert.equal(option.toolbox.feature.myDeath.show, true);
  option.toolbox.feature.myBirth.onclick();
  handlers.brushEnd({ areas: [{ coordRange: [[10, 50], [20, 70]] }] });
  assert.deepEqual(updates[0], { values: {
    'var-birthArea': '"bx":{"$gte":10,"$lte":50},"by":{"$gte":20,"$lte":70}',
  }, replace: true });
  option.toolbox.feature.myClear.onclick();
  assert.deepEqual(updates[1].values, {
    'var-birthArea': variables['${birthArea:raw}'], 'var-deathArea': variables['${deathArea:raw}'],
  });
});
