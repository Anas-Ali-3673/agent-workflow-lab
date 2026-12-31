import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, DomainError } from '../src/store.ts';
import { tick } from '../src/worker.ts';
import { createLabServer } from '../src/server.ts';

function fixture(t: {after: (fn: () => void) => void}) {
  let now=1000;
  const store=new Store(':memory:',()=>now);
  t.after(()=>store.close());
  return {store,advance:(ms:number)=>{now+=ms;}};
}
function balances(store: Store, tenant='studio-a') {
  const a=store.account(tenant);
  return [a!.available,a!.reserved,a!.spent];
}
test('idempotent submission reserves credits once',t=>{
  const {store}=fixture(t);
  const first=store.submit('studio-a','request-1','Draft campaign','success');
  const second=store.submit('studio-a','request-1','Draft campaign','success');
  assert.equal(first.job.id,second.job.id);
  assert.equal(second.replayed,true);
  assert.deepEqual(balances(store),[90,10,0]);
  assert.equal(store.list('studio-a').length,1);
});
test('same key with different input is rejected without changing balance',t=>{
  const {store}=fixture(t);
  store.submit('studio-a','same','one','success');
  assert.throws(()=>store.submit('studio-a','same','two','success'),(e)=>e instanceof DomainError&&e.status===409);
  assert.deepEqual(balances(store),[90,10,0]);
});
test('success settles reservation and cannot settle a second time',async t=>{
  const {store}=fixture(t);
  const {job}=store.submit('studio-a','run','Campaign','success');
  const claim=store.claim()!;
  assert.ok(store.finish(claim,{output:'{"headline":"Draft"}'}));
  assert.equal(store.finish(claim,{output:'duplicate'}),false);
  assert.equal(store.get('studio-a',job.id)!.state,'succeeded');
  assert.deepEqual(balances(store),[90,0,10]);
});
test('transient error backs off and succeeds on retry',async t=>{
  const {store,advance}=fixture(t);
  const {job}=store.submit('studio-a','transient','Campaign','transient');
  assert.ok(await tick(store));
  assert.equal(store.get('studio-a',job.id)!.state,'retry_wait');
  assert.deepEqual(balances(store),[90,10,0]);
  assert.equal(await tick(store),false);
  advance(1000);
  assert.ok(await tick(store));
  assert.equal(store.get('studio-a',job.id)!.state,'succeeded');
  assert.equal(store.get('studio-a',job.id)!.attempts,2);
  assert.deepEqual(balances(store),[90,0,10]);
});
test('permanent failure returns reserved credits',async t=>{
  const {store}=fixture(t);
  const {job}=store.submit('studio-a','bad','Campaign','permanent');
  await tick(store);
  assert.equal(store.get('studio-a',job.id)!.state,'failed');
  assert.deepEqual(balances(store),[100,0,0]);
});
test('exhausted retries return credits once',async t=>{
  const {store,advance}=fixture(t);
  const {job}=store.submit('studio-a','bad','Campaign','transient');
  const provider=async()=>({error:'unavailable',retryable:true});
  await tick(store,provider); advance(1000);
  await tick(store,provider); advance(2000);
  await tick(store,provider);
  assert.equal(store.get('studio-a',job.id)!.state,'failed');
  assert.deepEqual(balances(store),[100,0,0]);
  assert.equal(await tick(store,provider),false);
});
test('expired lease is recovered and stale worker cannot settle',async t=>{
  const {store,advance}=fixture(t);
  const {job}=store.submit('studio-a','stale','Campaign','success');
  const oldClaim=store.claim(100)!;
  advance(100);
  assert.equal(store.finish(oldClaim,{output:'stale'}),false);
  assert.equal(store.recover(),1);
  assert.equal(store.recover(),0);
  advance(1000);
  const next=store.claim()!;
  assert.notEqual(next.claim,oldClaim.claim);
  assert.equal(store.finish(oldClaim,{output:'stale'}),false);
  assert.equal(store.finish(next,{output:'new'}),true);
  assert.equal(store.get('studio-a',job.id)!.output,'new');
  assert.deepEqual(balances(store),[90,0,10]);
});
test('tenant scoping applies to jobs, keys, events and balances',t=>{
  const {store}=fixture(t);
  const a=store.submit('studio-a','same','Private A','success').job;
  const b=store.submit('studio-b','same','Private B','success').job;
  assert.notEqual(a.id,b.id);
  assert.equal(store.get('studio-b',a.id),undefined);
  assert.throws(()=>store.events('studio-b',a.id),(e)=>e instanceof DomainError&&e.status===404);
  assert.deepEqual(store.list('studio-b').map(x=>x.id),[b.id]);
  assert.deepEqual(balances(store,'studio-a'),[90,10,0]);
  assert.deepEqual(balances(store,'studio-b'),[90,10,0]);
});
test('insufficient credits is atomic: no job or partial reservation',t=>{
  const {store}=fixture(t);
  for(let i=0;i<10;i++)store.submit('studio-a','key-'+i,'Draft','success');
  assert.throws(()=>store.submit('studio-a','overflow','Draft','success'),(e)=>e instanceof DomainError&&e.status===409);
  assert.equal(store.list('studio-a').length,10);
  assert.deepEqual(balances(store),[0,100,0]);
});
test('invalid structured provider output fails and releases reservation',async t=>{
  const {store}=fixture(t);
  const {job}=store.submit('studio-a','invalid','Draft','success');
  await tick(store,async()=>({output:'{"bad":true}'}));
  assert.equal(store.get('studio-a',job.id)!.state,'failed');
  assert.deepEqual(balances(store),[100,0,0]);
});
test('invalid input is rejected before creating a job',t=>{
  const {store}=fixture(t);
  assert.throws(()=>store.submit('studio-a','','Draft','success'),DomainError);
  assert.throws(()=>store.submit('studio-a','k',' ','success'),DomainError);
  assert.equal(store.list('studio-a').length,0);
});
test('job and reservation persist across process restart',t=>{
  const dir=mkdtempSync(join(tmpdir(),'workflow-lab-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'test.db');
  const first=new Store(path);
  const {job}=first.submit('studio-a','durable','Draft','success');
  first.close();
  const second=new Store(path);
  try {
    assert.equal(second.get('studio-a',job.id)!.state,'queued');
    assert.deepEqual(balances(second),[90,10,0]);
  } finally {second.close();}
});
test('HTTP API returns replay and rejects cross-tenant event access',async t=>{
  const {store}=fixture(t);
  const server=createLabServer(store);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const address=server.address() as {port:number};
  const url='http://127.0.0.1:'+address.port;
  const headers={'x-demo-tenant':'studio-a','idempotency-key':'API-1','content-type':'application/json'};
  const payload=JSON.stringify({prompt:'Launch campaign',scenario:'success'});
  const first=await fetch(url+'/api/jobs',{method:'POST',headers,body:payload});
  assert.equal(first.status,201);
  const info=await first.json();
  const replay=await fetch(url+'/api/jobs',{method:'POST',headers,body:payload});
  assert.equal(replay.status,200);
  assert.equal((await replay.json()).job.id,info.job.id);
  const other=await fetch(url+'/api/jobs/'+info.job.id+'/events',{headers:{'x-demo-tenant':'studio-b'}});
  assert.equal(other.status,404);
  const dashboard=await fetch(url+'/api/dashboard',{headers});
  assert.equal((await dashboard.json()).account.reserved,10);
  assert.equal((await fetch(url+'/')).status,200);
});
