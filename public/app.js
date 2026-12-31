const el = id => document.getElementById(id);
let selected = null, refreshing = false;
const key = () => { el('key').value = crypto.randomUUID(); };
key();
function message(text, error=false) {
  el('feedback').textContent=text;
  el('feedback').classList.toggle('error',error);
}
async function request(path, options={}) {
  const res = await fetch(path,{...options,headers:{'x-demo-tenant':el('tenant').value,...options.headers}});
  const json=await res.json();
  if(!res.ok)throw new Error(json.error || 'Request failed');
  return json;
}
function create(tag, text, cls) {
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  if(cls)node.className=cls;
  return node;
}
async function refresh() {
  if(refreshing)return;
  refreshing=true;
  const tenant=el('tenant').value;
  try {
    const {account,jobs}=await request('/api/dashboard');
    if(tenant!==el('tenant').value)return;
    for(const k of ['available','reserved','spent'])el(k).textContent=account[k];
    const list=el('jobs');
    if(!jobs.length)list.replaceChildren(create('div','No runs yet. Start a workflow to see its history.','empty'));
    else {
      const fragment=document.createDocumentFragment();
      for(const job of jobs) {
        const b=create('button',undefined,'job'+(job.id===selected?' active':''));
        b.type='button';b.append(create('span',job.prompt,'prompt'),create('span',job.state.replaceAll('_',' '),'badge '+job.state),create('small','Attempt '+job.attempts+' of '+job.max_attempts),create('small',job.cost+' credits'));
        b.onclick=()=>{selected=job.id;refresh();};
        fragment.append(b);
      }
      list.replaceChildren(fragment);
    }
    const job=jobs.find(j=>j.id===selected);
    const output=el('output');
    if(!job) {el('selection').textContent='Select a run to inspect transitions and output.';el('events').replaceChildren();output.hidden=true;return;}
    el('selection').textContent=job.id+' · '+job.scenario;
    const {events}=await request('/api/jobs/'+job.id+'/events');
    if(tenant!==el('tenant').value||selected!==job.id)return;
    const fragment=document.createDocumentFragment();
    for(const event of events) {
      const row=create('div',undefined,'event');const kind=create('div');
      kind.append(create('strong',event.kind.replaceAll('_',' ')),create('time',new Date(event.at).toLocaleTimeString()));
      row.append(kind,create('div',event.detail));fragment.append(row);
    }
    el('events').replaceChildren(fragment);
    output.hidden=!job.output;
    if(job.output)output.textContent=JSON.stringify(JSON.parse(job.output),null,2);
  }catch(e){message(e.message,true);}finally{refreshing=false;}
}
el('create').onsubmit=async e=>{
  e.preventDefault();
  const submit=e.target.querySelector('button[type=submit]');submit.disabled=true;
  try{
    const result=await request('/api/jobs',{method:'POST',headers:{'content-type':'application/json','idempotency-key':el('key').value},body:JSON.stringify({prompt:el('prompt').value,scenario:el('scenario').value})});
    selected=result.job.id;
    message(result.replayed?'Existing run returned. No duplicate reservation.':'Workflow queued.');await refresh();
  }catch(err){message(err.message,true);}finally{submit.disabled=false;}
};
el('new-key').onclick=key;
el('tenant').onchange=()=>{selected=null;key();message('');refresh();};
el('refresh').onclick=refresh;
refresh();setInterval(refresh,1200);
