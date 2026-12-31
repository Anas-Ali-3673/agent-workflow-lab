import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Store, DomainError } from './store.ts';
import { tick } from './worker.ts';

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(body));
}
async function body(req: IncomingMessage) {
  let size = 0, input = '';
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) throw new DomainError('Request body too large',413);
    input += chunk.toString();
  }
  try {
    const value = JSON.parse(input);
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch { throw new DomainError('Expected a JSON object'); }
}
const assets: Record<string,[string,string]> = {
  '/':['index.html','text/html; charset=utf-8'],
  '/app.js':['app.js','text/javascript; charset=utf-8'],
  '/styles.css':['styles.css','text/css; charset=utf-8'],
};
export function createLabServer(store: Store) {
  return createServer(async (req,res) => {
    try {
      const path = new URL(req.url || '/', 'http://localhost').pathname;
      if (req.method === 'GET' && assets[path]) {
        const [file,type] = assets[path];
        res.writeHead(200,{'Content-Type':type,'Content-Security-Policy':"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",'X-Content-Type-Options':'nosniff'});
        return res.end(readFileSync(new URL('../public/'+file,import.meta.url)));
      }
      if (path === '/health' && req.method === 'GET') return json(res,200,{status:'ok'});
      const tenant = req.headers['x-demo-tenant'];
      if (typeof tenant !== 'string' || !['studio-a','studio-b'].includes(tenant)) throw new DomainError('Choose a demo tenant: studio-a or studio-b',400);
      if (req.method === 'GET' && path === '/api/dashboard') {
        return json(res,200,{account:store.account(tenant),jobs:store.list(tenant).map(publicJob)});
      }
      if (req.method === 'POST' && path === '/api/jobs') {
        const data = await body(req);
        const result = store.submit(tenant,req.headers['idempotency-key'] as string,data.prompt,data.scenario);
        return json(res,result.replayed?200:201,{job:publicJob(result.job),replayed:result.replayed});
      }
      const match = /^\/api\/jobs\/([0-9a-f-]+)\/events$/.exec(path);
      if (req.method === 'GET' && match) return json(res,200,{events:store.events(tenant,match[1])});
      return json(res,404,{error:'Not found'});
    } catch (error) {
      if (error instanceof DomainError) return json(res,error.status,{error:error.message});
      console.error(error);
      return json(res,500,{error:'Internal server error'});
    }
  });
}
function publicJob(job: ReturnType<Store['list']>[number]) {
  const { claim: _claim, tenant: _tenant, idem: _idem, ...safe } = job;
  return safe;
}
if (import.meta.main) {
  const path = process.env.LAB_DB || 'data/workflows.db';
  mkdirSync(dirname(path),{recursive:true});
  const store = new Store(path);
  const server = createLabServer(store);
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await tick(store); } catch (err) { console.error('worker tick failed',err); }
    finally { busy = false; }
  }, 400);
  server.listen(Number(process.env.PORT || 3000),'127.0.0.1',() => {
    console.log('Agent Workflow Lab: http://127.0.0.1:'+(process.env.PORT || 3000));
  });
  process.on('SIGINT', () => { clearInterval(timer); server.close(()=>{store.close();process.exit(0);}); });
}
