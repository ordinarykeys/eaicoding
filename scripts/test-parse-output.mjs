import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
const root=process.cwd();
await mkdir(path.join(root,'.tmp/yi-fixes'),{recursive:true});
const temp=await mkdtemp(path.join(root,'.tmp/yi-fixes/parse-output-'));
globalThis.window=globalThis;
globalThis.localStorage={getItem:()=>null,removeItem:()=>{}};
try {
 const outfile=path.join(temp,'actual.mjs');
 await build({stdin:{contents: "export { TOOL_REGISTRY, extractParsedEFilePublicApis } from './agent/tools'; export { archiveToolOutput, readToolOutput } from './agent/tool-output-store'; export { saveDialogText } from './save-dialog-text';",resolveDir:path.join(root,'src/services'),loader:'ts'},outfile,bundle:true,platform:'node',format:'esm',target:'node22',external:['@huggingface/transformers','onnxruntime-node'],plugins:[{name:'isolated-idb',setup(b){b.onResolve({filter:/^idb-keyval$/},()=>({path:'memory-idb',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'import { createToolOutputIdbFixture } from '+JSON.stringify(path.join(root,'scripts/helpers/tool-output-idb-fixture.mjs'))+'; const fixture=createToolOutputIdbFixture(); export const { createStore, get, set, del, keys, delMany, update }=fixture;',loader:'js',resolveDir:root}));}}]});
 const api=await import(pathToFileURL(outfile).href);
 const marker='PRIVATE_METHOD_IN_MIDDLE';
 const output='首'.repeat(16000)+marker+'尾'.repeat(16000);
 let nativeCalls=0;
 mockIPC((cmd)=>{if(cmd==='sync_easy_language_env')return null;assert.equal(cmd,'parse_efile');nativeCalls++;return {success:true,output,summary:null,error:null,output_path:'D:/fixture/current.txt',input_sha256:'a'.repeat(64),output_sha256:'b'.repeat(64)};});
 const content=await api.TOOL_REGISTRY.parse_efile.executor({target_path:'D:/fixture/project.e'},{userInput:'解析',sessionId:null,allowDialog:false});
 assert.equal(nativeCalls,1);assert.equal(content.output,output);assert(!content.output_excerpt.includes(marker));assert.equal(content.output_path,'D:/fixture/current.txt');
 const result={toolCallId:'parse-one',toolName:'parse_efile',ok:true,content,durationMs:1};
 const ref=await api.archiveToolOutput('parse-fixture','run-one',result);
 let cursor={},json='';
 for(let pageNo=0;pageNo<200;pageNo++){const page=await api.readToolOutput('parse-fixture',ref,{...cursor,maxChars:3000,maxLines:50});assert.notEqual(page.status,'missing');json+=page.lines.map(x=>x.text+(x.complete?String.fromCharCode(10):'')).join('');if(!page.nextCursor)break;cursor=page.nextCursor;}
 assert.equal(JSON.parse(json).content.output,output);
 const declarations=['.程序集 测试类, , 公开, 说明','.子程序 测试方法, 整数型, 公开, "方法,说明"',...Array.from({length:12},(_,i)=>'.参数 参数'+i+', 整数型, 参考 可空, "说明,尾部'+i+'"')].join(String.fromCharCode(10));
 const indexed=api.extractParsedEFilePublicApis(declarations,'测试方法',10);
 const findParams=value=>{if(!value||typeof value!=='object')return undefined;if(Array.isArray(value.params)&&value.params.length===12)return value.params;for(const v of Object.values(value)){const found=findParams(v);if(found)return found;}return undefined;};
 const params=findParams(indexed);assert(params);assert.equal(params.length,12);assert(params[11].description.includes('说明,尾部11'));
 let writes=[];
 mockIPC((cmd,args)=>{if(cmd==='read_text_file_for_agent')return {code_hash:'c'.repeat(64)};if(cmd==='write_text_file'){writes.push(args);return {path:args.filePath};}throw new Error(cmd);});
 await api.saveDialogText('D:/fixture/save.epl','源码','utf-8');assert.equal(writes[0].expectedHash,'c'.repeat(64));
 writes=[];mockIPC((cmd,args)=>{if(cmd==='read_text_file_for_agent')throw 'not_found: 文件不存在：D:/fixture/new.epl';if(cmd==='write_text_file'){writes.push(args);return {};}throw new Error(cmd);});
 await api.saveDialogText('D:/fixture/new.epl','新建','utf-8');assert.equal(writes[0].expectedHash,null);
 writes=[];mockIPC((cmd)=>{if(cmd==='read_text_file_for_agent')throw '读取文件失败：access denied';writes.push(cmd);return {};});
 await assert.rejects(api.saveDialogText('D:/fixture/denied.epl','覆盖','utf-8'));assert.equal(writes.length,0);
 process.stdout.write('PASS complete parse output archives and recovers the middle; quoted fields and all parameters survive; dialog saves bind hashes and reject read failures'+String.fromCharCode(10));
} finally {clearMocks();await rm(temp,{recursive:true,force:true});}
