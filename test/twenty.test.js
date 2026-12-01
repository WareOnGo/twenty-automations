import test from 'node:test';
import assert from 'node:assert/strict';
import { getChannelPartnerOptions, listRecordsSince, listRecordPages } from '../src/services/twenty.service.js';

process.env.TWENTY_CRM_BASE_URL='https://twenty.invalid';
process.env.TWENTY_CRM_API_KEY='test-only';
const record=id=>({id,updatedAt:'2026-10-08T00:00:00Z'});
const page=(records,hasNextPage=false,endCursor=null)=>({data:{notes:records},pageInfo:{hasNextPage,endCursor}});
const transport=pages=>async()=>({ok:true,json:async()=>pages.shift()});

test('follows cursors and preserves all fields',async()=>{
  const calls=[];
  const pages=[page([{...record('a'),bodyV2:{markdown:'full body'},newField:42}],true,'cursor1'),page([record('b')])];
  const fetchImpl=async(url)=>{calls.push(url);return {ok:true,json:async()=>pages.shift()};};
  const records=await listRecordsSince('notes',{fetchImpl,sinceISO:'2026-10-01T00:00:00Z'});
  assert.equal(records.length,2);
  assert.equal(records[0].newField,42);
  assert.equal(calls[1].searchParams.get('starting_after'),'cursor1');
  assert.equal(calls[0].searchParams.get('filter'),'updatedAt[gte]:2026-10-01T00:00:00Z');
});

for(const [name,pages] of [
  ['missing data',[{pageInfo:{hasNextPage:false}}]],
  ['missing page metadata',[{data:{notes:[]}}]],
  ['empty unfinished page',[page([],true,'cursor')]],
  ['missing cursor',[page([record('a')],true)]],
  ['repeated cursor',[page([record('a')],true,'same'),page([record('b')],true,'same')]],
  ['duplicate ID',[page([record('a')],true,'cursor'),page([record('a')])]],
  ['invalid timestamp',[page([{id:'a',updatedAt:'invalid'}])]],
]) test(`rejects ${name} instead of returning partial records`,async()=>{
  await assert.rejects(listRecordsSince('notes',{fetchImpl:transport(pages)}));
});

test('page cap is an error, not successful truncation',async()=>{
  await assert.rejects(listRecordsSince('notes',{fetchImpl:transport([page([record('a')],true,'cursor')]),maxPages:1}),/page limit/);
});

test('timeout includes stalled JSON body reads',async()=>{
  const fetchImpl=async(url,{signal})=>({ok:true,json:()=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(new Error('body timeout')),{once:true});
  })});
  await assert.rejects(listRecordsSince('notes',{fetchImpl,pageTimeoutMs:10}),/body timeout/);
});

test('HTTP failures never expose provider response bodies',async()=>{
  await assert.rejects(listRecordsSince('notes',{fetchImpl:async()=>({ok:false,status:502,json:async()=>({secret:'no'})})}),/HTTP 502/);
});

test('page iteration fetches only when the consumer asks for the next page',async()=>{
  let calls=0;
  const pages=[page([record('a')],true,'cursor1'),page([record('b')])];
  const fetchImpl=async()=>{calls++; return {ok:true,json:async()=>pages.shift()};};
  const iterator=listRecordPages('notes',{fetchImpl});
  assert.equal(calls,0);
  assert.deepEqual((await iterator.next()).value,[record('a')]);
  assert.equal(calls,1);
  assert.deepEqual((await iterator.next()).value,[record('b')]);
  assert.equal(calls,2);
  assert.equal((await iterator.next()).done,true);
});

test('iterator rejects a later duplicate after an earlier valid page',async()=>{
  const iterator=listRecordPages('notes',{fetchImpl:transport([page([record('a')],true,'cursor'),page([record('a')])])});
  assert.deepEqual((await iterator.next()).value,[record('a')]);
  await assert.rejects(iterator.next(),/duplicate record/);
});

test('iterator rejects a provider page that exceeds the requested batch size',async()=>{
  const iterator=listRecordPages('notes',{fetchImpl:transport([page([record('a'),record('b')])]),pageLimit:1});
  await assert.rejects(iterator.next(),/oversized page/);
});

// Synthetic metadata only; the real channel-partner roster belongs in Twenty.
const partnerOptions = [{ label: 'Synthetic Partner A', value: 'SYNTHETIC_A', color: 'blue' }];
const opportunityMetadata = (field = {}) => ({ namePlural: 'opportunities', isActive: true,
  fields: [{ name: 'channelPartnerAssigned', type: 'MULTI_SELECT', isActive: true, options: partnerOptions, ...field }] });
const metadataPage = (objects, hasNextPage = false, endCursor = null) => ({ data: { objects }, pageInfo: { hasNextPage, endCursor } });

test('channel-partner metadata follows cursors and returns exact live labels and values', async () => {
  const pages = [metadataPage([{ namePlural: 'companies' }], true, 'next-object'), metadataPage([opportunityMetadata()])];
  const calls = [];
  const options = await getChannelPartnerOptions({ fetchImpl: async (url, init) => {
    calls.push(url);
    assert.equal(init.headers.Authorization, 'Bearer test-only');
    assert.equal(url.pathname, '/rest/metadata/objects');
    return { ok: true, json: async () => pages.shift() };
  } });
  assert.deepEqual(options, [{ label: 'Synthetic Partner A', value: 'SYNTHETIC_A' }]);
  assert.equal(calls[1].searchParams.get('starting_after'), 'next-object');
});

test('channel-partner options refresh after edits, additions, and removals without a restart', async () => {
  const changed = [{ label: 'Renamed Synthetic Partner', value: 'SYNTHETIC_B' }];
  const fetchImpl = transport([metadataPage([opportunityMetadata()]),
    metadataPage([opportunityMetadata({ options: changed })]), metadataPage([opportunityMetadata({ options: [] })])]);
  assert.equal((await getChannelPartnerOptions({ fetchImpl }))[0].value, 'SYNTHETIC_A');
  assert.deepEqual(await getChannelPartnerOptions({ fetchImpl }), changed);
  assert.deepEqual(await getChannelPartnerOptions({ fetchImpl }), []);
});

for (const [name, body] of [
  ['missing objects', { pageInfo: { hasNextPage: false } }],
  ['missing page info', { data: { objects: [opportunityMetadata()] } }],
  ['missing opportunity', metadataPage([])],
  ['inactive opportunity', metadataPage([{ ...opportunityMetadata(), isActive: false }])],
  ['missing field', metadataPage([{ ...opportunityMetadata(), fields: [] }])],
  ['inactive field', metadataPage([opportunityMetadata({ isActive: false })])],
  ['changed field type', metadataPage([opportunityMetadata({ type: 'RELATION' })])],
  ['missing options', metadataPage([opportunityMetadata({ options: null })])],
  ['malformed option', metadataPage([opportunityMetadata({ options: [null] })])],
  ['missing label', metadataPage([opportunityMetadata({ options: [{ value: 'SYNTHETIC_A' }] })])],
  ['blank value', metadataPage([opportunityMetadata({ options: [{ label: 'Synthetic', value: '' }] })])],
  ['duplicate values', metadataPage([opportunityMetadata({ options: [...partnerOptions, ...partnerOptions] })])],
  ['missing cursor', metadataPage([{ namePlural: 'companies' }], true)],
]) test(`channel-partner metadata rejects ${name}`, async () => {
  await assert.rejects(getChannelPartnerOptions({ fetchImpl: transport([body]) }), /Twenty metadata:/);
});

test('channel-partner metadata rejects looping or capped pagination', async () => {
  const body = metadataPage([{ namePlural: 'companies' }], true, 'same-cursor');
  await assert.rejects(getChannelPartnerOptions({ fetchImpl: transport([body, body]) }), /incomplete pagination/);
  await assert.rejects(getChannelPartnerOptions({ fetchImpl: transport([body]), maxPages: 1 }), /page limit/);
});

test('channel-partner metadata failures never expose upstream bodies and body reads time out', async () => {
  let bodyRead = false;
  await assert.rejects(getChannelPartnerOptions({ fetchImpl: async () => ({ ok: false, status: 403,
    json: async () => { bodyRead = true; return { private: 'data' }; } }) }), /^Error: Twenty metadata: HTTP 403$/);
  assert.equal(bodyRead, false);
  await assert.rejects(getChannelPartnerOptions({ pageTimeoutMs: 10,
    fetchImpl: async (url, { signal }) => ({ ok: true, json: () => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('metadata timeout')), { once: true });
    }) }) }), /metadata timeout/);
});
