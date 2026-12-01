import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncEngine } from '../src/services/sync-engine.js';

const before = new Date('2026-10-01T00:00:00Z');
const at = '2026-10-08T00:00:00Z';
const opportunity = (id, extra={}) => ({id, createdAt:at, updatedAt:at, stage:'NEW_LEAD', primaryAssigneeUserId:null, secondaryAssigneeUserId:null, ...extra});
const note = (id, extra={}) => ({id, createdAt:at, updatedAt:at, noteTargets:[], ...extra});

const deferred = operation => ({then:(resolve,reject)=>Promise.resolve().then(operation).then(resolve,reject)});

function fixture(streams={}, members=[]) {
  const state = {
    checkpoints:new Map(['opportunities','notes','tasks'].map(object => [object,{object,lastUpdatedAt:before}])),
    opportunities:new Map(), raw:new Map(), transitions:[], calls:[], reads:[], deletions:[],
    failOpps:new Set(), failRaw:new Set(), failActivity:false, stale:0, deleted:0,
  };
  const db = {
    verifiedNumber:{findMany:async()=>members},
    syncCheckpoint:{
      findUnique:async({where})=>state.checkpoints.get(where.object),
      upsert:async({where,create,update})=>{
        const row=state.checkpoints.get(where.object);
        state.checkpoints.set(where.object,row?{...row,...update}:create);
      },
      updateMany:async({where,data})=>{
        const row=state.checkpoints.get(where.object);
        if(!row || (where.OR && row.lastRunStatus==='locked')) return {count:0};
        Object.assign(row,data); return {count:1};
      },
      create:async({data})=>{
        if(state.checkpoints.has(data.object)) throw new Error('duplicate');
        state.checkpoints.set(data.object,data);
      },
    },
    opportunity:{
      findMany:async({where,select})=>{
        state.reads.push({where,select});
        return [...state.opportunities.values()].filter(r=>where.opportunityId.in.includes(r.opportunityId));
      },
      upsert:({where,update,create})=>deferred(()=>{
        if(state.failOpps.has(where.opportunityId)) throw new Error('injected write failure');
        const row=state.opportunities.get(where.opportunityId);
        state.opportunities.set(where.opportunityId,row?{...row,...update}:create);
      }),
      update:async({where,data})=>{
        if(state.failActivity) throw new Error('injected activity failure');
        Object.assign(state.opportunities.get(where.opportunityId),data);
      },
      count:async({where})=>where.opportunityId?state.stale:state.opportunities.size,
      updateMany:async(args)=>{state.deletions.push(args); state.deleted+=state.stale; return {count:state.stale};},
    },
    stageTransition:{create:({data})=>deferred(()=>state.transitions.push(data))},
    $transaction:async(operations)=>{
      const originalOpportunities=structuredClone(state.opportunities);
      const originalTransitions=structuredClone(state.transitions);
      try { return await Promise.all(operations); }
      catch(error) { state.opportunities=originalOpportunities; state.transitions=originalTransitions; throw error; }
    },
    $executeRaw:async(strings,...values)=>{
      assert.match(strings.join(''),/INSERT INTO public.crm_records/);
      const [object,id,data,links]=values;
      if(state.failRaw.has(id)) throw new Error('injected raw failure');
      state.raw.set(`${object}:${id}`,{data:JSON.parse(data),opportunityIds:JSON.parse(links)});
      return 1;
    },
    $queryRaw:async()=>[{active:0,stale:0}],
  };
  const engine=createSyncEngine({prisma:db,logger:{log(){},warn(){},error(){}},listRecordPages:async function*(object,opts){
    state.calls.push({object,...opts});
    if(streams[object] instanceof Error) throw streams[object];
    if(typeof streams[object]==='function') { yield* streams[object](state); return; }
    const records=streams[object]??[];
    for(let i=0;i<records.length;i+=opts.pageLimit) yield records.slice(i,i+opts.pageLimit);
  }});
  return {...engine,state,streams};
}

test('keeps full snapshots and refreshes relations with unchanged parent updatedAt',async()=>{
  const f=fixture({opportunities:[opportunity('o',{position:1,searchVector:'raw-index',secondaryAssignee:'SECONDARY_TEAMMATE',timelineActivities:[{id:'event'}],owner:{name:'New owner'}})]});
  f.state.opportunities.set('o',{opportunityId:'o',stage:'NEW_LEAD',data:opportunity('o',{owner:{name:'Old owner'}}),lastMeaningfulUpdateAt:before});
  const result=await f.runSync();
  assert.equal(result.status,'ok');
  assert.deepEqual(f.state.opportunities.get('o').data,f.streams.opportunities[0]);
  assert.equal(f.state.opportunities.get('o').lastMeaningfulUpdateAt.getTime(),before.getTime());
  assert.equal(f.state.transitions.length,0);
  assert.ok(f.state.calls.every(c=>c.sinceISO===null));
});

test('earlier failed opportunity cannot be skipped by a later success or deletion reconciliation',async()=>{
  const f=fixture({opportunities:[opportunity('a'),opportunity('b',{updatedAt:'2026-10-08T00:10:00Z'})]});
  f.state.failOpps.add('a'); f.state.stale=1;
  let result=await f.runSync({full:true});
  assert.equal(result.status,'partial');
  assert.equal(result.streams.opportunities.failures,1);
  assert.equal(f.state.checkpoints.get('opportunities').lastUpdatedAt,before);
  assert.equal(f.state.checkpoints.get('opportunities').lastRunStatus,'error');
  assert.equal(f.state.deleted,0);
  f.state.failOpps.clear(); f.state.stale=0;
  result=await f.runSync();
  assert.equal(result.status,'ok');
  assert.ok(f.state.opportunities.has('a'));
  assert.equal(f.state.checkpoints.get('opportunities').lastUpdatedAt.toISOString(),'2026-10-08T00:10:00.000Z');
});

test('retains complete note/task JSON and unlinked records, with no note truncation in raw storage',async()=>{
  const f=fixture({notes:[note('n',{bodyV2:{markdown:'x'.repeat(5000)},noteTargets:[{targetCompanyId:'company'}]})],tasks:[note('t',{status:'TODO',bodyV2:{markdown:'Complete task body'},taskTargets:[]})]});
  await f.runSync();
  assert.deepEqual(f.state.raw.get('notes:n').data,f.streams.notes[0]);
  assert.deepEqual(f.state.raw.get('tasks:t').data,f.streams.tasks[0]);
});

test('failed raw snapshot keeps checkpoint and retries the record',async()=>{
  const f=fixture({notes:[note('a'),note('b')]}); f.state.failRaw.add('a');
  assert.equal((await f.runSync()).status,'partial');
  assert.equal(f.state.checkpoints.get('notes').lastUpdatedAt,before);
  assert.equal(f.state.checkpoints.get('notes').lastRunStatus,'error');
  f.state.failRaw.clear();
  assert.equal((await f.runSync()).status,'ok');
  assert.ok(f.state.raw.has('notes:a'));
});

test('failed activity application retains checkpoint even when raw write succeeded',async()=>{
  const f=fixture({opportunities:[opportunity('o')],notes:[note('n',{noteTargets:[{targetOpportunityId:'o'}]})]});
  f.state.failActivity=true;
  assert.equal((await f.runSync()).status,'partial');
  assert.ok(f.state.raw.has('notes:n'));
  assert.equal(f.state.checkpoints.get('notes').lastUpdatedAt,before);
});

test('raw records survive missing parents and link on the next cycle without a source timestamp change',async()=>{
  const f=fixture({notes:[note('n',{bodyV2:{markdown:'existing note'},updatedBy:{source:'MANUAL'},noteTargets:[{targetOpportunityId:'later'}]})]});
  assert.equal((await f.runSync()).streams.notes.unresolvedLinks,1);
  f.streams.opportunities=[opportunity('later')];
  await f.runSync();
  assert.equal(f.state.opportunities.get('later').lastNoteText,'existing note');
  assert.equal(f.state.opportunities.get('later').lastMeaningfulUpdateKind,'note');
});

test('malformed/incomplete fetch cannot mark success or soft-delete mirrors',async()=>{
  const f=fixture({opportunities:new Error('incomplete pagination')}); f.state.stale=1;
  assert.equal((await f.runSync({full:true})).status,'partial');
  assert.equal(f.state.checkpoints.get('opportunities').lastUpdatedAt,before);
  assert.equal(f.state.deleted,0);
});

test('deletion safety valve surfaces partial status and leaves watermark intact',async()=>{
  const f=fixture({opportunities:[opportunity('o')]}); f.state.stale=51;
  const result=await f.runSync({full:true});
  assert.equal(result.status,'partial');
  assert.equal(result.streams.opportunities.reconciliationSkipped,true);
  assert.equal(f.state.deleted,0);
  assert.equal(f.state.checkpoints.get('opportunities').lastUpdatedAt,before);
});

test('checkpoint never moves backwards after a full refresh',async()=>{
  const f=fixture({notes:[note('n',{updatedAt:'2026-09-01T00:00:00Z'})]});
  await f.runSync();
  assert.equal(f.state.checkpoints.get('notes').lastUpdatedAt.getTime(),before.getTime());
});


test('first-sight opportunities set a baseline without inventing a historical transition',async()=>{
  const createdAt='2026-08-01T00:00:00Z';
  const f=fixture({opportunities:[opportunity('o',{createdAt,stage:'PROPOSAL_SHARED'})]});
  await f.runSync();
  assert.equal(f.state.transitions.length,0);
  assert.equal(f.state.opportunities.get('o').stageEnteredAt.toISOString(),new Date(createdAt).toISOString());
});

test('real stage change appends exactly once and keeps the source change time through later refreshes',async()=>{
  const f=fixture({opportunities:[opportunity('o',{stage:'PROPOSAL_SHARED',updatedBy:{source:'MANUAL'}})]});
  f.state.opportunities.set('o',{opportunityId:'o',stage:'NEW_LEAD',data:opportunity('o',{stage:'NEW_LEAD'}),stageEnteredAt:before});
  f.state.transitions.push({opportunityId:'o',fromStage:'INQUIRY',toStage:'NEW_LEAD',changedAt:before});
  await f.runSync();
  const entered=f.state.opportunities.get('o').stageEnteredAt;
  assert.equal(f.state.transitions.length,2);
  assert.equal(f.state.transitions[1].fromStage,'NEW_LEAD');
  assert.equal(f.state.transitions[1].toStage,'PROPOSAL_SHARED');
  assert.equal(f.state.transitions[1].changedAt.toISOString(),new Date(at).toISOString());
  f.streams.opportunities[0]={...f.streams.opportunities[0],owner:{name:'Updated internal owner'},updatedAt:'2026-10-08T01:00:00Z'};
  f.streams.notes=[note('n',{updatedAt:'2026-10-08T02:00:00Z',updatedBy:{source:'MANUAL'},noteTargets:[{targetOpportunityId:'o'}]})];
  await f.runSync({full:true});
  assert.equal(f.state.transitions.length,2);
  assert.equal(f.state.opportunities.get('o').stageEnteredAt.getTime(),entered.getTime());
  assert.equal(f.state.transitions[0].changedAt.getTime(),before.getTime());
});

test('failed stage snapshot rolls back its transition, and retry logs the move once',async()=>{
  const f=fixture({opportunities:[opportunity('o',{stage:'PROPOSAL_SHARED'})]});
  f.state.opportunities.set('o',{opportunityId:'o',stage:'NEW_LEAD',data:opportunity('o',{stage:'NEW_LEAD'}),stageEnteredAt:before});
  f.state.failOpps.add('o');
  assert.equal((await f.runSync()).status,'partial');
  assert.equal(f.state.transitions.length,0);
  assert.equal(f.state.opportunities.get('o').stage,'NEW_LEAD');
  assert.equal(f.state.opportunities.get('o').stageEnteredAt.getTime(),before.getTime());
  f.state.failOpps.clear();
  await f.runSync();
  await f.runSync();
  assert.equal(f.state.transitions.length,1);
  assert.equal(f.state.opportunities.get('o').stage,'PROPOSAL_SHARED');
});


test('secondary assignee changes are retained even without an opportunity timestamp bump',async()=>{
  const f=fixture({opportunities:[opportunity('o',{secondaryAssigneeUserId:'00000000-0000-4000-8000-000000000001'})]});
  await f.runSync();
  const entered=f.state.opportunities.get('o').stageEnteredAt;
  f.streams.opportunities[0]={...f.streams.opportunities[0],secondaryAssigneeUserId:'00000000-0000-4000-8000-000000000002'};
  await f.runSync();
  assert.equal(f.state.opportunities.get('o').data.secondaryAssigneeUserId,'00000000-0000-4000-8000-000000000002');
  assert.equal(f.state.opportunities.get('o').stageEnteredAt.getTime(),entered.getTime());
  assert.equal(f.state.transitions.length,0);
});

test('live channel-partner selections refresh without changing sales activity or stage clocks', async () => {
  const f = fixture({ opportunities: [opportunity('o', { channelPartnerAssigned: ['SYNTHETIC_A'],
    updatedBy: { source: 'MANUAL' } })] });
  await f.runSync();
  const baseline = f.state.opportunities.get('o');
  const meaningfulAt = baseline.lastMeaningfulUpdateAt.getTime();
  const stageEnteredAt = baseline.stageEnteredAt.getTime();
  for (const [index, selections] of [['SYNTHETIC_B', 'SYNTHETIC_C'], []].entries()) {
    f.streams.opportunities[0] = { ...f.streams.opportunities[0], channelPartnerAssigned: selections,
      // Cover relation-only refreshes and manual reassignment with a new timestamp.
      updatedAt: index === 0 ? at : '2026-12-01T00:00:00Z' };
    assert.equal((await f.runSync()).status, 'ok');
    const mirrored = f.state.opportunities.get('o');
    assert.deepEqual(mirrored.data.channelPartnerAssigned, selections);
    assert.equal(mirrored.lastMeaningfulUpdateAt.getTime(), meaningfulAt);
    assert.equal(mirrored.stageEnteredAt.getTime(), stageEnteredAt);
    assert.equal(mirrored.assigneeEmail, null);
  }
  assert.equal(f.state.transitions.length, 0);
});

test('saves each opportunity page before fetching the next and reads at most 60 old snapshots',async()=>{
  const records=Array.from({length:125},(_,i)=>opportunity(`o${i}`));
  const f=fixture({opportunities:async function*(state){
    yield records.slice(0,60);
    assert.equal(state.opportunities.size,60);
    assert.equal(state.checkpoints.get('opportunities').lastUpdatedAt,before);
    yield records.slice(60,120);
    assert.equal(state.opportunities.size,120);
    yield records.slice(120);
  }});
  const result=await f.runSync();
  assert.equal(result.status,'ok');
  assert.equal(result.streams.opportunities.count,125);
  assert.equal(f.state.opportunities.size,125);
  assert.deepEqual(f.state.reads.map(r=>r.where.opportunityId.in.length),[60,60,5]);
});

test('a failed later opportunity page retains the checkpoint and cannot reconcile deletions',async()=>{
  const f=fixture({opportunities:async function*(){
    yield [opportunity('first',{stage:'PROPOSAL_SHARED'})];
    throw new Error('second page failed');
  }});
  f.state.opportunities.set('first',{opportunityId:'first',data:opportunity('first'),stage:'NEW_LEAD'});
  f.state.stale=1;
  assert.equal((await f.runSync({full:true})).status,'partial');
  assert.equal(f.state.opportunities.get('first').stage,'PROPOSAL_SHARED');
  assert.equal(f.state.checkpoints.get('opportunities').lastUpdatedAt,before);
  assert.equal(f.state.checkpoints.get('opportunities').lastRunStatus,'error');
  assert.equal(f.state.deleted,0);
  assert.equal(f.state.checkpoints.get('__sync_lock__').lastRunStatus,'idle');
  f.streams.opportunities=[opportunity('first',{stage:'PROPOSAL_SHARED'})];
  f.state.stale=0;
  assert.equal((await f.runSync()).status,'ok');
  assert.equal(f.state.transitions.length,1);
});

test('full reconciliation retains IDs from every successfully saved page',async()=>{
  const records=Array.from({length:125},(_,i)=>opportunity(`o${i}`));
  const f=fixture({opportunities:records}); f.state.stale=1;
  assert.equal((await f.runSync({full:true})).status,'ok');
  assert.deepEqual(f.state.deletions[0].where.opportunityId.notIn,records.map(r=>r.id));
});

test('a failed later note page preserves saved raw notes but cannot publish success',async()=>{
  const f=fixture({notes:async function*(state){
    yield [note('first')];
    assert.ok(state.raw.has('notes:first'));
    throw new Error('second page failed');
  }});
  const result=await f.runSync({full:true});
  assert.equal(result.status,'partial');
  assert.equal(f.state.checkpoints.get('notes').lastUpdatedAt,before);
  assert.equal(f.state.checkpoints.get('notes').lastRunStatus,'error');
  assert.equal(f.state.deleted,0);
});

test('activity clocks and note text aggregate across pages, with bounded parent lookups',async()=>{
  const records=Array.from({length:125},(_,i)=>opportunity(`o${i}`));
  const notes=records.map((r,i)=>note(`n${i}`,{bodyV2:{markdown:`note ${i}`},noteTargets:[{targetOpportunityId:r.id}]}));
  // The newest note has no text: an older nonempty note still supplies the excerpt.
  notes.push(note('newer',{updatedAt:'2026-10-08T02:00:00Z',updatedBy:{source:'MANUAL',name:'Teammate'},noteTargets:[{targetOpportunityId:'o0'}]}));
  const f=fixture({opportunities:records,notes});
  const result=await f.runSync();
  assert.equal(result.status,'ok');
  assert.equal(result.streams.notes.count,126);
  assert.equal(f.state.opportunities.get('o0').lastNoteText,'note 0');
  assert.equal(f.state.opportunities.get('o0').lastNoteAt.toISOString(),'2026-10-08T02:00:00.000Z');
  assert.equal(f.state.opportunities.get('o0').lastMeaningfulUpdateKind,'note');
  assert.equal(f.state.opportunities.get('o124').lastNoteText,'note 124');
  assert.ok(f.state.reads.every(r=>r.where.opportunityId.in.length<=60));
});


test('website intake stays unassigned while explicit ownership and other intake keep working', async () => {
  const members = [
    { twenty_user_id: 'creator', name: 'Creator', email: 'creator@example.com' },
    { twenty_user_id: 'owner', name: 'Owner', email: 'owner@example.com' },
    { twenty_user_id: '00000000-0000-4000-8000-000000000008', name: 'Ranita', email: 'ranita@example.com' },
  ];
  const intake = { leadSource: 'WEBSITE_SEO', primaryAssigneeUserId: null, secondaryAssigneeUserId: null, ownerId: null,
    description: 'Website reference: website:enquiry:42\nSource: homepage',
    createdBy: { source: 'API', workspaceMemberId: 'creator' } };
  const f = fixture({ opportunities: [
    opportunity('seo', intake),
    opportunity('ads', { ...intake, leadSource: 'WEBSITE_GOOGLE_ADS' }),
    opportunity('request', { ...intake, description: 'Website reference: website:customer_request:9007199254740993\nSource: warehouse-request' }),
    opportunity('assigned', { ...intake, primaryAssigneeUserId: '00000000-0000-4000-8000-000000000008' }),
    opportunity('owned', { ...intake, ownerId: 'owner' }),
    opportunity('whatsapp', { ...intake, leadSource: 'WHATSAPP_INBOUND' }),
    opportunity('manual', { ...intake, createdBy: { source: 'MANUAL', workspaceMemberId: 'creator' } }),
  ] }, members);
  assert.equal((await f.runSync()).status, 'ok');
  const email = id => f.state.opportunities.get(id).assigneeEmail;
  assert.equal(email('seo'), null);
  assert.equal(email('ads'), null);
  assert.equal(email('request'), null);
  assert.equal(email('assigned'), 'ranita@example.com');
  assert.equal(email('owned'), 'owner@example.com');
  assert.equal(email('whatsapp'), 'creator@example.com');
  assert.equal(email('manual'), 'creator@example.com');
  f.streams.opportunities[0] = opportunity('seo', { ...intake, primaryAssigneeUserId: '00000000-0000-4000-8000-000000000008' });
  await f.runSync();
  assert.equal(email('seo'), 'ranita@example.com');
  f.streams.opportunities[0] = opportunity('seo', intake);
  await f.runSync();
  assert.equal(email('seo'), null, 'removing an explicit assignee keeps this integration unassigned');
});

test('existing website API integrations retain their creator fallback without this integration reference', async () => {
  const members = [{ twenty_user_id: 'creator', name: 'Creator', email: 'creator@example.com' }];
  const descriptions = [undefined, null, '', 42, {}, 'Existing website import',
    'Details\nWebsite reference: website:enquiry:42',
    'Website reference: another-system:enquiry:42',
    'Website reference: website:other:42',
    'Website reference: website:enquiry:unknown',
    'Website reference: website:enquiry:42-extra',
    'Website reference: website:enquiry:42 unrelated text'];
  const records = ['WEBSITE_SEO', 'WEBSITE_GOOGLE_ADS'].flatMap(leadSource =>
    descriptions.map((description, index) => opportunity(`${leadSource}-${index}`, {
      leadSource, description, primaryAssigneeUserId: null, secondaryAssigneeUserId: null, ownerId: null,
      createdBy: { source: 'API', workspaceMemberId: 'creator' },
    })));
  const f = fixture({ opportunities: records }, members);
  assert.equal((await f.runSync()).status, 'ok');
  for (const record of records) {
    const mirrored = f.state.opportunities.get(record.id);
    assert.equal(mirrored.assigneeEmail, 'creator@example.com', record.id);
    assert.deepEqual(mirrored.data, record, 'the original CRM record is preserved');
  }
});

test('other integrations keep the original assignee, owner, then creator precedence', async () => {
  const members = [
    { twenty_user_id: 'creator', name: 'Creator', email: 'creator@example.com' },
    { twenty_user_id: 'owner', name: 'Owner', email: 'owner@example.com' },
    { twenty_user_id: '00000000-0000-4000-8000-000000000008', name: 'Ranita', email: 'ranita@example.com' },
  ];
  const leadSources = ['WHATSAPP_INBOUND', 'OUTREACH', 'EXISTING_CLIENT', 'CLIENT_OWNER_REFERRAL',
    'SYNTHETIC_SOURCE_A', 'SYNTHETIC_SOURCE_B', 'BROKER', 'TOLET_BOARDS', 'WEBSITE_SEO', 'WEBSITE_GOOGLE_ADS'];
  const cases = [
    { primaryAssigneeUserId: '00000000-0000-4000-8000-000000000008', ownerId: 'owner', expected: 'ranita@example.com' },
    { primaryAssigneeUserId: null, secondaryAssigneeUserId: null, ownerId: 'owner', expected: 'owner@example.com' },
    { primaryAssigneeUserId: null, secondaryAssigneeUserId: null, ownerId: null, expected: 'creator@example.com' },
    { primaryAssigneeUserId: null, expected: 'creator@example.com' },
  ];
  const records = leadSources.flatMap(leadSource => cases.map(({ expected, ...ownership }, index) =>
    opportunity(`${leadSource}-${index}`, { leadSource, ...ownership,
      createdBy: { source: 'API', workspaceMemberId: 'creator' } })));
  const f = fixture({ opportunities: records }, members);
  assert.equal((await f.runSync()).status, 'ok');
  for (const leadSource of leadSources) {
    for (const [index, { expected }] of cases.entries()) {
      assert.equal(f.state.opportunities.get(`${leadSource}-${index}`).assigneeEmail, expected);
    }
  }
});


test('both user assignments receive briefing attribution once without using stale tags or guessing email', async () => {
  const primary = '00000000-0000-4000-8000-000000000001';
  const secondary = '00000000-0000-4000-8000-000000000002';
  const f = fixture({ opportunities: [opportunity('o', { primaryAssigneeUserId: primary,
    secondaryAssigneeUserId: secondary, assignedTo: ['STALE'], secondaryAssignee: 'STALE' })] },
    [{ twenty_user_id: primary, email: 'PRIMARY@example.test' }, { twenty_user_id: secondary, email: 'secondary@example.test' }]);
  await f.runSync();
  assert.equal(f.state.opportunities.get('o').assigneeEmail, 'primary@example.test,secondary@example.test');
  f.streams.opportunities[0].secondaryAssigneeUserId = primary;
  await f.runSync();
  assert.equal(f.state.opportunities.get('o').assigneeEmail, 'primary@example.test');
  f.streams.opportunities[0].primaryAssigneeUserId = '00000000-0000-4000-8000-000000000099';
  f.streams.opportunities[0].secondaryAssigneeUserId = null;
  await f.runSync();
  assert.equal(f.state.opportunities.get('o').assigneeEmail, null);
});
