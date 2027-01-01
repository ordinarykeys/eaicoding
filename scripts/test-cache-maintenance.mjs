import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

// Isolated Chromium origin + real IndexedDB. No app store, model, native IPC,
// fixture file or installed model/cache is modified by this test.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const idbPath = path.join(root, 'node_modules/idb-keyval/dist/index.js');
const environmentTypes = await readFile(path.join(root, 'node_modules/@huggingface/transformers/types/env.d.ts'), 'utf8');
assert.match(environmentTypes, /useBrowserCache: boolean/, 'installed Transformers supports browser cache switch');
assert.match(environmentTypes, /useWasmCache: boolean/, 'installed Transformers supports bundled wasm cache switch');
const entry = [
  "import * as images from '@/services/image-attachments';",
  "import * as maintenance from '@/services/cache-maintenance';",
  "import * as search from '@/services/knowledge/module-search';",
  "import * as library from '@/services/knowledge/module-library';",
  "import * as model from '@/services/agent/knowledge/jingyi-vector-search';",
  "import * as idb from 'idb-keyval';",
  'const control = globalThis.__CACHE_FIXTURE__;',
  'const originalFetch = globalThis.fetch.bind(globalThis);',
  'globalThis.fetch = async (input, options) => { if (String(input).startsWith("/models/")) { control.prebuiltFetches++; return new Response("missing", {status:404}); } return originalFetch(input, options); };',
  'const deferred = () => { let resolve; const promise = new Promise(done => {resolve=done}); return {promise,resolve}; };',
  'const api = { id: "needle-api", kind: "subprogram", name: "needle", className: "", returnType: "", signature: "needle()", description: "fixture", line: 1, params: [], isPublic: true };',
  'const index = (id, data="") => ({moduleId:id, parsedTextHash:"source", cacheMetadata:{version:library.MODULE_INDEX_CACHE_VERSION,sourceHash:"source",modelSignature:model.JINGYI_MODEL_SIGNATURE},apis:[{...api}],assemblies:[],vectorIndex:data ? {model:"Xenova/bge-small-zh-v1.5",dimension:2,encoding:"int8",scale:127,data,apiOrder:[api.id],builtAt:1} : null});',
  'const addModule = async (id, data="") => { control.modules.push({id,name:id,status:"ready",storedPath:"/fixture/"+id,apiCount:1}); await idb.set(library.idbModuleKey(id),index(id,data)); search.evictModuleCache(id); };',
  'const query = id => search.searchUserModules("needle",{moduleIds:[id],useVector:false});',
  'const holdRead = id => { const gate={started:deferred(),release:deferred()}; control.readGates.set(library.idbModuleKey(id),gate); return gate; };',
  'const png = async color => { const canvas=document.createElement("canvas"); canvas.width=canvas.height=2; const context=canvas.getContext("2d"); context.fillStyle=color; context.fillRect(0,0,2,2); const blob=await new Promise(done=>canvas.toBlob(done,"image/png")); return new Uint8Array(await blob.arrayBuffer()); };',
  'const image = async color => images.saveNormalizedImage({bytes:await png(color),width:2,height:2,name:color});',
  'const age = async (ref, now) => { const saved=await idb.get(ref.id); await idb.set(ref.id,{...saved,unreferencedSince:now-maintenance.IMAGE_UNREFERENCED_RETENTION_MS-1}); };',
  'const roots = overrides => ({sessions:[],executions:[],draftImages:[],complete:true,migrationReady:true,historyReady:true,...overrides});',
  'const collect = (snapshot, now) => maintenance.maintainCaches({readRoots:()=>snapshot,now});',
  'const message = (id, refs=[]) => ({id,role:"user",content:"fixture",timestamp:1,images:refs});',
  'const trace = (replacementHistory=[], toolResults=[]) => ({steps:[{toolCalls:[],toolResults}],replacementHistory});',
  'globalThis.fixture={...images,...maintenance,...search,...library,...model,idb,control,deferred,index,addModule,query,holdRead,png,image,age,roots,collect,message,trace};',
].join('\n');
const controlSource = [
  'export const control = globalThis.__CACHE_FIXTURE__ ??= {modules:[],reads:new Map(),readGates:new Map(),failReads:new Set(),pipelineCalls:0,failPipelines:1,failIndexEmbeds:false,prebuiltFetches:0,afterDelete:null,nativeCalls:0};',
].join('\n');
const idbSource = [
  `import * as real from ${JSON.stringify(idbPath)};`,
  "import {control} from 'cache-control';",
  'export * from '+JSON.stringify(idbPath)+';',
  'export const createStore=(...args)=>{const use=real.createStore(...args);return(mode,callback)=>use(mode,store=>callback(new Proxy(store,{get(target,key){if(key==="delete")return(...values)=>{const result=target.delete(...values);const hook=control.afterDelete;if(hook){control.afterDelete=null;queueMicrotask(hook)}return result;};const value=Reflect.get(target,key,target);return typeof value==="function"?value.bind(target):value;}})));};',
  'export async function get(key,store){if(String(key).startsWith("eaicoding-user-module:")){control.reads.set(key,(control.reads.get(key)||0)+1);if(control.failReads.has(key))throw new Error("fixture read failure");const gate=control.readGates.get(key);const value=await real.get(key,store);if(gate){control.readGates.delete(key);gate.started.resolve();await gate.release.promise;}return value;}return real.get(key,store);}',
].join('\n');
const transformerSource = [
  "import {control} from 'cache-control';",
  'export const env=control.env={backends:{onnx:{wasm:{}}},useBrowserCache:true,useWasmCache:true};',
  'export async function pipeline(){control.pipelineCalls++;if(control.failPipelines-->0)throw new Error("fixture model failure");return async text=>{if(control.failIndexEmbeds&&text.includes("fixture-item"))throw new Error("fixture index failure");return {data:new Float32Array([1,0])};};}',
].join('\n');
const settingsSource = [
  "import {control} from 'cache-control';",
  'export const useSettingsStore={getState:()=>({userModules:control.modules,addUserModule:module=>control.modules.push(module),updateUserModule:(id,patch)=>Object.assign(control.modules.find(module=>module.id===id),patch),removeUserModule:id=>control.modules=control.modules.filter(module=>module.id!==id)})};',
].join('\n');
let server, browser;
try {
  const result = await build({absWorkingDir:root,bundle:true,platform:'browser',format:'esm',target:'es2022',write:false,logLevel:'error',tsconfig:path.join(root,'tsconfig.json'),stdin:{resolveDir:root,sourcefile:'cache-fixture.ts',loader:'ts',contents:entry},plugins:[{name:'cache-fixture',setup(builder){
    builder.onResolve({filter:/^(?:cache-control|idb-keyval|@huggingface\/transformers|@tauri-apps\/(?:api\/core|plugin-fs))$/},args=>({path:args.path,namespace:'cache-fixture'}));
    builder.onResolve({filter:/(?:^@\/stores\/settings$|module-worker-client$|jingyi-data$)/},args=>({path:args.path,namespace:'cache-fixture'}));
    builder.onLoad({filter:/.*/,namespace:'cache-fixture'},args=>{
      let contents;
      if(args.path==='cache-control')contents=controlSource;
      else if(args.path==='idb-keyval')contents=idbSource;
      else if(args.path==='@huggingface/transformers')contents=transformerSource;
      else if(args.path.includes('stores/settings'))contents=settingsSource;
      else if(args.path.endsWith('jingyi-data'))contents='export const JINGYI_ITEMS=[{name:"fixture-item",category:"fixture",class_name:"",return_type:"",signature:"()",description:"",params:[]}];';
      else if(args.path.endsWith('module-worker-client'))contents='export const moduleWorkerRequest=async()=>{throw new Error("Native indexing is outside this fixture")};';
      else contents="import {control} from 'cache-control'; export const invoke=async()=>{control.nativeCalls++;throw new Error('Unexpected native IPC')}; export const readFile=invoke; export const stat=invoke;";
      return {contents,loader:'js',resolveDir:root};
    });
  }}]});
  const script=result.outputFiles[0].contents;
  server=createServer((request,response)=>{response.setHeader('Cache-Control','no-store');if(request.url==='/fixture.js'){response.setHeader('Content-Type','text/javascript');response.end(script);}else {response.setHeader('Content-Type','text/html');response.end('<!doctype html><script type="module" src="/fixture.js"></script>');}});
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  const playwrightPath=process.env.EAICODING_PLAYWRIGHT_MODULE;
  let playwright;
  try {
    playwright=await import(playwrightPath ? (playwrightPath.startsWith('file:') ? playwrightPath : pathToFileURL(path.resolve(playwrightPath)).href) : 'playwright');
  } catch (cause) {
    throw new Error('Playwright is required for this browser test. Install it in the project or set EAICODING_PLAYWRIGHT_MODULE to its absolute entry path.', { cause });
  }
  const {chromium}=playwright;
  browser=await chromium.launch({headless:true});
  const context=await browser.newContext();
  const page=await context.newPage();
  const pageErrors=[];page.on('pageerror',error=>pageErrors.push(error.message));
  await page.goto('http://127.0.0.1:'+server.address().port);
  await page.waitForFunction(()=>Boolean(globalThis.fixture));
  const results=await page.evaluate(async()=>{
    const f=globalThis.fixture, c=f.control, results=[];
    const check=(value,message)=>{if(!value)throw new Error(message);};
    const same=(actual,expected,message)=>check(JSON.stringify(actual)===JSON.stringify(expected),message+': '+JSON.stringify(actual)+' !== '+JSON.stringify(expected));
    const test=async(name,work)=>{await work();results.push('PASS '+name);};
    const readCount=id=>c.reads.get(f.idbModuleKey(id))||0;
    const originalNow=Date.now;let clock=originalNow();Date.now=()=>clock;
    const now=clock;
    try {
      await test('model load dedup, cooldown retry, shared extractor and bundled cache switches',async()=>{
        const failed=await Promise.allSettled(Array.from({length:8},()=>f.getJingyiExtractor()));
        check(failed.every(item=>item.status==='rejected'),'all initial callers observe failure');same(c.pipelineCalls,1,'one model load');
        clock+=f.MODEL_RETRY_COOLDOWN_MS-1;await f.getJingyiExtractor().catch(()=>{});same(c.pipelineCalls,1,'cooldown suppresses model load');
        clock++;const loaded=await Promise.all(Array.from({length:8},()=>f.getJingyiExtractor()));same(c.pipelineCalls,2,'exactly one retry');check(loaded.every(value=>value===loaded[0]),'one successful extractor');
        check(c.env.useBrowserCache===false&&c.env.useWasmCache===false,'local model/wasm do not duplicate browser cache');same(c.env.backends.onnx.wasm.wasmPaths,'/ort/','bundled wasm path');
      });
      await test('failed vector index resets after cooldown and later semantic search recovers',async()=>{
        c.failIndexEmbeds=true;const first=await f.semanticSearchJingyiModule('query',2);check(!first.enabled,'index build failed');const attempts=c.prebuiltFetches;
        c.failIndexEmbeds=false;clock+=f.MODEL_RETRY_COOLDOWN_MS-1;check(!(await f.semanticSearchJingyiModule('query',2)).enabled,'index cooldown active');same(c.prebuiltFetches,attempts,'no rebuild during cooldown');
        clock++;const next=await f.semanticSearchJingyiModule('query',2);check(next.enabled&&next.indexed_count===1,'index rebuilt');same(c.prebuiltFetches,attempts+1,'one retry');same(c.pipelineCalls,2,'extractor shared across retries');
      });
      await test('concurrent module loads deduplicate and failed reads are retryable',async()=>{
        await f.addModule('dedup');const gate=f.holdRead('dedup');const calls=Array.from({length:10},()=>f.query('dedup'));await gate.started.promise;same(readCount('dedup'),1,'one IndexedDB read');gate.release.resolve();const found=await Promise.all(calls);check(found.every(value=>value.matches.length===1),'all searches resolve');
        f.evictModuleCache('dedup');c.failReads.add(f.idbModuleKey('dedup'));await f.query('dedup').then(()=>{throw new Error('expected read failure')},()=>{});c.failReads.clear();check((await f.query('dedup')).matches.length===1,'failure is not sticky');
      });
      await test('eviction during a load neither returns stale matches nor clears a newer load',async()=>{
        await f.addModule('race');const firstGate=f.holdRead('race');const stale=f.query('race');await firstGate.started.promise;f.evictModuleCache('race');
        const replacement=f.index('race');replacement.apis[0].description='new index';await f.idb.set(f.idbModuleKey('race'),replacement);const nextGate=f.holdRead('race');const fresh=f.query('race');await nextGate.started.promise;
        firstGate.release.resolve();same((await stale).matches.length,0,'invalidated read cannot escape');const follower=f.query('race');same(readCount('race'),2,'old finally did not erase fresh load');nextGate.release.resolve();
        check((await fresh).matches[0].description==='new index','fresh read retained');await follower;await f.query('race');same(readCount('race'),2,'fresh cache retained');
      });
      await test('module LRU retains 32 entries and refreshes recency on hits',async()=>{
        const ids=Array.from({length:f.MODULE_CACHE_MAX_ENTRIES+1},(_,index)=>'lru-'+index);for(const id of ids)await f.addModule(id);for(const id of ids.slice(0,-1))await f.query(id);
        await f.query(ids[0]);await f.query(ids.at(-1));await f.query(ids[0]);same(readCount(ids[0]),1,'recently used entry retained');await f.query(ids[1]);same(readCount(ids[1]),2,'least recent entry evicted');same(f.MODULE_CACHE_MAX_BYTES,64*1024*1024,'64MiB default');
        for(const module of c.modules)f.evictModuleCache(module.id);
      });
      await test('estimated module bytes bound retained indexes and oversized indexes stay searchable',async()=>{
        const text='A'.repeat(17*1024*1024);await f.addModule('bytes-a',text);await f.addModule('bytes-b',text);await f.query('bytes-a');await f.query('bytes-b');await f.query('bytes-a');same(readCount('bytes-a'),2,'byte limit evicts before count limit');
        const huge='A'.repeat(f.MODULE_CACHE_MAX_BYTES/2+1024);await f.addModule('oversized',huge);check((await f.query('oversized')).matches.length===1,'oversized index searchable');await f.query('oversized');same(readCount('oversized'),2,'oversized index not retained');
        for(const module of c.modules)f.evictModuleCache(module.id);await f.idb.clear();c.modules=[];
      });
      await test('index version/source/model validation preserves legacy and incompatible originals',async()=>{
        const legacy=f.index('legacy','AQI=');delete legacy.cacheMetadata;await f.idb.set(f.idbModuleKey('legacy'),legacy);const read=await f.loadStoredIndex('legacy');check(read.apis.length===1&&read.vectorIndex===null,'legacy lexical search survives');check((await f.idb.get(f.idbModuleKey('legacy'))).vectorIndex,'legacy original preserved');
        for(const kind of ['version','source','model']){const value=f.index(kind,'AQI=');if(kind==='version')value.cacheMetadata.version++;if(kind==='source')value.cacheMetadata.sourceHash='different';if(kind==='model')value.cacheMetadata.modelSignature='old-model';await f.idb.set(f.idbModuleKey(kind),value);const loaded=await f.loadStoredIndex(kind);check(kind==='model'?loaded?.vectorIndex===null:loaded===undefined,kind+' invalidated');check(await f.idb.get(f.idbModuleKey(kind)),kind+' original preserved');}
        await f.saveStoredIndex(f.index('not-current'),()=>false);check(!await f.idb.get(f.idbModuleKey('not-current')),'superseded write skipped');
        await f.idb.clear();
      });
      await test('shared image SHA survives referenced sessions then ages for seven days',async()=>{
        const bytes=await f.png('#001122');const ref=await f.saveNormalizedImage({bytes,width:2,height:2,name:'first'});const duplicate=await f.saveNormalizedImage({bytes,width:2,height:2,name:'second'});same(ref.id,duplicate.id,'shared SHA identity');same((await f.idb.keys()).length,1,'one shared stored image');
        await f.age(ref,now);let roots=f.roots({sessions:[{messages:[f.message('a',[ref])]},{messages:[f.message('b',[duplicate])]}]});same((await f.collect(roots,now)).deleted,0,'both references protect');
        roots.sessions.shift();f.notifyImageAttachmentRootsChanged();same((await f.collect(roots,now)).deleted,0,'remaining session protects');await f.loadImageData(ref);
        roots.sessions=[];f.notifyImageAttachmentRootsChanged();same((await f.collect(roots,now)).marked,1,'first unreferenced scan only marks');same((await f.collect(roots,now+f.IMAGE_UNREFERENCED_RETENTION_MS-1)).deleted,0,'retention not elapsed');same((await f.collect(roots,now+f.IMAGE_UNREFERENCED_RETENTION_MS)).deleted,1,'second scan after retention removes orphan');
      });
      await test('history, checkpoint draft, replacement trace, journal, drafts, queue and pins retain bytes',async()=>{
        const refs=[];for(let index=0;index<9;index++){const ref=await f.image('#'+(0x102030+index).toString(16));await f.age(ref,now);refs.push(ref);}
        const historyMessage=f.message('history',[refs[0]]);historyMessage.agentTrace=f.trace([f.message('replacement',[refs[1]])],[{content:{images:[refs[2]]}}]);
        const pin=f.pinImageAttachments([refs[6]]);const roots=f.roots({extraRoots:[{messages:[historyMessage],historyDraft:{images:[refs[7]]}}],executions:[{conversation:[],trace:f.trace(),journal:{call:{call:{arguments:{nested:[refs[3]]}},result:{content:{}}}}}],draftImages:[refs[4]],queuedImages:[refs[5]]});
        const result=await f.collect(roots,now);same(result.deleted,1,'only orphan deleted');for(const ref of refs.slice(0,-1))check(await f.idb.get(ref.id),'retained reference '+ref.name);check(!await f.idb.get(refs.at(-1).id),'orphan deleted');pin.release();await f.idb.clear();
      });
      await test('unknown history, incomplete hydration/migration, busy state and failed scans forbid deletion',async()=>{
        const ref=await f.image('#331122');await f.age(ref,now);for(const patch of [{historyReady:false},{historyReady:undefined},{complete:false},{migrationReady:false},{busy:true}]){const result=await f.collect(f.roots(patch),now);check(result.status==='skipped'&&result.deleted===0,'not ready skips');check(await f.idb.get(ref.id),'not ready keeps bytes');}
        let reads=0;const result=await f.maintainCaches({readRoots:()=>{if(++reads===2)throw new Error('fixture failed history scan');return f.roots();},now});check(result.reason==='scan_failed'&&result.deleted===0,'second scan failure closed');check(await f.idb.get(ref.id),'failed scan retained bytes');await f.idb.clear();
      });
      await test('second root scan protects newly referenced images and concurrent maintenance deduplicates',async()=>{
        const ref=await f.image('#441122');await f.age(ref,now);let reads=0;const result=await f.maintainCaches({readRoots:()=>f.roots(++reads===2?{draftImages:[ref]}:{}),now});same(result.deleted,0,'second scan adds reference');check(await f.idb.get(ref.id),'newly referenced image retained');
        const hold=f.deferred();reads=0;const first=f.maintainCaches({readRoots:async()=>{reads++;await hold.promise;return f.roots();},now});const second=f.maintainCaches({readRoots:()=>{throw new Error('duplicate scan')},now});check(first===second,'one maintenance promise');hold.resolve();const completed=await first;same(reads,2,'only two complete scans');same(completed.deleted,1,'one deletion');
      });
      await test('root generation changes during a scan cancel deletion',async()=>{
        const ref=await f.image('#551122');await f.age(ref,now);let reads=0;const result=await f.maintainCaches({readRoots:()=>{if(++reads===2)f.notifyImageAttachmentRootsChanged();return f.roots();},now});same(result.reason,'roots_changed','generation guard');same(result.deleted,0,'no delete on stale generation');check(await f.idb.get(ref.id),'stale scan retains bytes');await f.idb.clear();
      });
      await test('a pin added after IDB delete is queued aborts that transaction',async()=>{
        const ref=await f.image('#661122');await f.age(ref,now);let pin;c.afterDelete=()=>{pin=f.pinImageAttachments([ref]);};const result=await f.collect(f.roots(),now);same(result.deleted,0,'queued deletion aborted');same(result.reason,'roots_changed','pin invalidated scan');check(await f.idb.get(ref.id),'pinned byte record survives abort');pin.release();await f.idb.clear();
      });
      await test('reimport during queued deletion is serialized, preserves SHA and clears old garbage mark',async()=>{
        const bytes=await f.png('#771122');const input={bytes,width:2,height:2,name:'reimport'};const ref=await f.saveNormalizedImage(input);await f.age(ref,now);let imported;c.afterDelete=()=>{imported=f.saveNormalizedImage(input);};const result=await f.collect(f.roots(),now);same(result.deleted,0,'import aborts deletion');same((await imported).id,ref.id,'same SHA reimported');const saved=await f.idb.get(ref.id);check(saved&&saved.unreferencedSince===undefined,'reimport clears garbage mark');await f.idb.clear();
      });
      await test('queued import protects before its SHA is known and cancellation/failure release activity',async()=>{
        const bytes=await f.png('#881122');const held=f.deferred();const pin=f.pinImageAttachments();const pending=f.importImageFile({size:bytes.length,name:'queued.png',arrayBuffer:()=>held.promise},{pin});same(f.imageAttachmentActivity().activeImports,1,'pending read counted');same((await f.collect(f.roots(),now)).reason,'busy','unknown SHA import blocks GC');pin.release();held.resolve(bytes.buffer);await pending.then(()=>{throw new Error('expected canceled import')},error=>same(error.name,'AbortError','unmount cancels import'));same(f.imageAttachmentActivity().activeImports,0,'canceled import released');same(f.imageAttachmentActivity().pinnedIds.size,0,'released pin empty');
        await f.saveNormalizedImage({bytes,width:1,height:1,name:'bad dimensions'}).then(()=>{throw new Error('expected validation failure')},()=>{});same(f.imageAttachmentActivity().activeImports,0,'failed save released');
        const imported=await f.importImageFile(new File([bytes],'after-failure.png',{type:'image/png'}));check(await f.idb.get(imported.id),'admission queue recovers after failure');await f.idb.clear();
      });
      await test('malformed roots fail closed and non-image originals are never touched',async()=>{
        const ref=await f.image('#991122');await f.age(ref,now);const malformed=await f.collect(f.roots({extraRoots:[{messages:[{images:[{id:ref.id,sha256:'invalid'}]}]}]}),now);same(malformed.reason,'scan_failed','malformed reference fails closed');check(await f.idb.get(ref.id),'malformed scan keeps attachment');
        const moduleKey=f.idbModuleKey('only-original');await f.idb.set(moduleKey,{source:'only copy'});await f.idb.set('eaicoding-tool-output:v1:history:ref',{body:'retained tool original'});await f.collect(f.roots(),now);check((await f.idb.get(moduleKey)).source==='only copy','module index untouched');check(await f.idb.get('eaicoding-tool-output:v1:history:ref'),'tool original untouched');same(c.nativeCalls,0,'no native filesystem mutation');
      });
      return results;
    } finally {Date.now=originalNow;}
  });
  assert.deepEqual(pageErrors,[],'fixture has no uncaught browser errors');
  for(const line of results)console.log(line);
  console.log('PASS '+results.length+' isolated cache/GC cases using real IndexedDB');
  await context.close();
} finally {
  await browser?.close();
  if(server)await new Promise(done=>server.close(done));
}
