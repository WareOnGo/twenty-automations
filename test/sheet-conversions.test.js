import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversionEvents, conversionTime, evolveConversions, conversionDatasets, planConversionUpdate, validateConversionOptions } from '../src/lib/sheet-conversions.js';

const options = { uploadSheetId: 1, retractionsSheetId: 2, name: 'Synthetic qualification',
  from: '2026-10-01T00:00:00.000Z', qualifiedStages: ['RFQ_RECEIVED', 'PROPOSAL_SHARED'], retractionStage: 'RFQ_NOT_RELEVANT' };
const at = minute => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
const record = (id, gclid = 'synthetic-click') => ({ id, gclid });
const event = (leadId, minute, toStage, provenance = 'audit') => ({ leadId, at: at(minute), key: `event:${leadId}:${minute}`, toStage, provenance });
const evolve = (state, records, events) => evolveConversions(state, records, events, options);
const active = state => conversionDatasets(state, options)[0].rows;
const retractions = state => conversionDatasets(state, options)[1].rows;

test('backfill qualifies from history, retains lost/on-hold and ignores never-qualified or pre-start leads', () => {
  const records = ['a','b','c','d','e'].map(id => record(id, 'synthetic-' + id));
  const state = evolve(null, records, [event('a',1,'RFQ_RECEIVED'),event('a',2,'DEAL_LOST'),
    event('b',1,'PROPOSAL_SHARED'),event('b',2,'DEAL_ON_HOLD'),event('c',1,'NEW_LEAD'),
    event('d',1,'OWNER_LEADS'),event('e',1,'RFQ_NOT_RELEVANT')]);
  assert.equal(active(state).length,2); assert.equal(retractions(state).length,0);
  assert.equal(active(state)[0][2],conversionTime(at(1)));
  assert.equal(active(evolve(null,[record('a')],[{...event('a',1,'RFQ_RECEIVED'),at:'2026-09-01T00:00:00.000Z'}])).length,0);
});

test('duplicates keep conversion while ANY submission remains valid, including lost previously-qualified leads', () => {
  const records = [record('a'),record('b')];
  let state=evolve(null,records,[event('a',1,'RFQ_RECEIVED'),event('b',2,'PROPOSAL_SHARED')]);
  const frozen=active(state)[0][2];
  state=evolve(state,records,[event('a',3,'RFQ_NOT_RELEVANT'),event('b',4,'DEAL_LOST')]);
  assert.equal(active(state).length,1);assert.equal(active(state)[0][2],frozen);assert.equal(retractions(state).length,0);
  state=evolve(state,records,[event('b',5,'RFQ_NOT_RELEVANT')]);
  assert.equal(active(state).length,0);assert.deepEqual(retractions(state),[['synthetic-click',options.name,frozen,conversionTime(at(5)),'RETRACT']]);
  state=evolve(state,records,[event('a',6,'RFQ_RECEIVED')]);
  assert.equal(active(state)[0][2],conversionTime(at(6)));assert.equal(retractions(state).length,1);
  state=evolve(state,records,[event('a',7,'RFQ_NOT_RELEVANT')]);
  assert.equal(retractions(state).length,2,'two different episodes with the same GCLID must both be retained');
  assert.deepEqual(evolve(state,records,[event('a',7,'RFQ_NOT_RELEVANT')]),state,'retries cannot duplicate a retraction');
});

test('audit catches retract/requalify within one cron interval and freezes times on subsequent stage moves', () => {
  const records=[record('a')];let state=evolve(null,records,[event('a',1,'RFQ_RECEIVED')]);
  state=evolve(state,records,[event('a',2,'RFQ_NOT_RELEVANT'),event('a',3,'PROPOSAL_SHARED'),event('a',4,'RFQ_RECEIVED')]);
  assert.equal(active(state)[0][2],conversionTime(at(3)));assert.equal(retractions(state).length,1);
  const duplicate=record('b');state=evolve(state,[...records,duplicate],[event('b',0,'RFQ_RECEIVED')]);
  assert.equal(active(state)[0][2],conversionTime(at(3)),'late earlier duplicate cannot mutate a counted time');
});

test('simultaneous duplicate handoff preserves the counted episode', () => {
  const records=[record('a'),record('b')];let state=evolve(null,records,[event('a',1,'RFQ_RECEIVED')]);
  const frozen=active(state)[0][2];
  state=evolve(state,records,[event('a',2,'RFQ_NOT_RELEVANT'),event('b',2,'RFQ_RECEIVED')]);
  assert.equal(active(state)[0][2],frozen);assert.equal(retractions(state).length,0);
});

test('leaving a filter cannot qualify an uncounted lead; reentering observes qualification once', () => {
  const lead={...record('a'),stage:'NEW_LEAD',polledAt:at(1)};
  let state=evolve(null,[lead],[event('a',1,'NEW_LEAD')]);
  const excluded={...lead,stage:'RFQ_RECEIVED',polledAt:at(2),eligible:false};
  state=evolve(state,[excluded],[event('a',2,'RFQ_RECEIVED')]);assert.equal(active(state).length,0);
  const included={...excluded,eligible:true,polledAt:at(3)};
  state=evolve(state,[included],[event('a',2,'RFQ_RECEIVED')]);assert.equal(active(state)[0][2],conversionTime(at(3)));
  state=evolve(state,[{...included,eligible:false}],[]);assert.equal(active(state).length,1,'leaving filter does not retract counted episodes');
});

test('native happensAt wins over record updatedAt and polling is an explicitly observed fallback', () => {
  const records=[{...record('a'),stage:'RFQ_RECEIVED',polledAt:at(10)}, {...record('b','other'),stage:'PROPOSAL_SHARED',polledAt:at(11)}];
  const native=[{id:'audit-one',leadId:'a',toStage:'RFQ_RECEIVED',at:at(2)}];
  const polls=[{id:'poll-one',leadId:'a',toStage:'RFQ_RECEIVED',changedAt:at(8),detectedAt:at(10)},
    {id:'poll-two',leadId:'b',toStage:'PROPOSAL_SHARED',changedAt:at(3),detectedAt:at(10)}];
  const events=conversionEvents(records,native,polls,new Date(at(11)));
  const state=evolve(null,records,events);
  assert.equal(active(state)[0][2],conversionTime(at(2)));
  assert.equal(active(state)[1][2],conversionTime(at(10)));
  assert.equal(state.episodes[1].provenance,'observed');
  const later=conversionEvents(records.map(r=>({...r,polledAt:at(20)})),native,polls,new Date(at(20)));
  assert.deepEqual(evolve(state,records,later),state);
});

test('history-free qualification uses first observed sync time and persists it', () => {
  const records=[{...record('a'),stage:'RFQ_RECEIVED',polledAt:at(10)}];
  let state=evolve(null,records,conversionEvents(records,[],[],new Date(at(10))));
  records[0].polledAt=at(20);
  state=evolve(state,records,conversionEvents(records,[],[],new Date(at(20))));
  assert.equal(active(state)[0][2],conversionTime(at(10)));
});

test('prior manual uploads keep exact timestamps, historical uncounted retractions are not invented', () => {
  const records=[record('a'),record('b','second')];
  const seed={version:1,leads:{},episodes:[],initialized:false,seeds:[{gclid:'synthetic-click',conversionAt:at(2)}],seededThrough:at(10)};
  const events=[event('a',1,'RFQ_RECEIVED'),event('a',3,'RFQ_NOT_RELEVANT'),event('a',4,'RFQ_RECEIVED'),
    event('b',5,'RFQ_RECEIVED'),event('b',6,'RFQ_NOT_RELEVANT')];
  let state=evolve(seed,records,events);
  assert.equal(active(state)[0][2],conversionTime(at(2)));assert.equal(retractions(state).length,0);
  state=evolve(state,records,[event('a',12,'RFQ_NOT_RELEVANT'),event('a',13,'PROPOSAL_SHARED')]);
  assert.equal(retractions(state)[0][2],conversionTime(at(2)));assert.equal(active(state)[0][2],conversionTime(at(13)));
});

test('exact GCLIDs remain literal and policy/identity changes and impossible clocks fail closed', () => {
  const records=[record('a',' =synthetic-click ')];const state=evolve(null,records,[event('a',1,'RFQ_RECEIVED')]);
  assert.equal(active(state)[0][0],' =synthetic-click ');
  assert.throws(()=>evolve(state,[record('a','changed')],[event('a',2,'RFQ_RECEIVED')]),/ID_CHANGED/);
  assert.throws(()=>evolveConversions(state,records,[],{...options,name:'Changed'}),/POLICY_CHANGED/);
  assert.throws(()=>evolve(state,records,[{...event('a',1,'RFQ_NOT_RELEVANT'),key:'zz'}]),/TIME_COLLISION/);
  assert.throws(()=>validateConversionOptions({...options,retractionsSheetId:1},0),/INVALID/);
  assert.throws(()=>validateConversionOptions({...options,qualifiedStages:['RFQ_NOT_RELEVANT']},0),/INVALID/);
  const tricky=evolve(null,[record('__proto__')],[event('__proto__',1,'RFQ_RECEIVED')]);
  assert.equal(active(tricky).length,1);assert.equal({}.active,undefined);
});

test('dedicated feed owns only its columns, clears stale rows, and writes TEXT without formulas', () => {
  const state=evolve(null,[record('a','=SYNTHETIC()')],[event('a',1,'RFQ_RECEIVED')]);
  const feed=conversionDatasets(state,options)[0];
  const sheet={sheetId:1,rowCount:100,columnCount:3,values:[feed.columns,['old',options.name,conversionTime(at(0))],['stale',options.name,conversionTime(at(0))]]};
  const requests=planConversionUpdate(feed,sheet);const write=requests.find(r=>r.updateCells).updateCells;
  assert.equal(write.range.endRowIndex,3);assert.equal(write.rows.length,2,'omitted row inside updateCells range is cleared');
  assert.deepEqual(write.rows[1].values[0].userEnteredValue,{stringValue:'=SYNTHETIC()'});
  assert.equal(write.rows[1].values[2].userEnteredFormat.numberFormat.type,'TEXT');
  assert.deepEqual(planConversionUpdate(feed,{...sheet,values:[feed.columns,...feed.rows]}),[]);
  assert.throws(()=>planConversionUpdate(feed,{...sheet,values:[[...feed.columns,'Manual notes']]}),/HEADER_MISMATCH/);
});
