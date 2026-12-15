import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { on, once } from 'node:events'
import { get } from 'node:http'
let process,base,token,temp
const bootstrap='integration-only-ephemeral-bootstrap'
async function api(path,options={}){const {auth=token,body,method='GET',headers={}}=options;return fetch(base+path,{method,headers:{...auth?{Authorization:`Bearer ${auth}`}:{},...body!==undefined?{'Content-Type':'application/json'}:{},...headers},body:body===undefined?undefined:JSON.stringify(body)})}
async function sync(operations,cursor=0){const r=await api('/api/sync',{method:'POST',body:{cursor,operations}});return {status:r.status,data:await r.json()}}
const op=(id,type,entity,data)=>({operation_id:id,changes:[{entity_type:type,entity_id:entity,data}]})
before(async()=>{
 temp=await mkdtemp(join(tmpdir(),'homework-cloud-'));base='http://127.0.0.1:18879'
 process=spawn('node',['node_modules/wrangler/bin/wrangler.js','dev','--local','--port','18879','--persist-to',temp,'--var',`BOOTSTRAP_SECRET:${bootstrap}`,'--var',`AI_CREDENTIAL_ENCRYPTION_KEY:${[...crypto.getRandomValues(new Uint8Array(32))].map(n=>n.toString(16).padStart(2,'0')).join('')}`,'--var',`AI_CREDENTIAL_MLKEM_SEED:${[...crypto.getRandomValues(new Uint8Array(64))].map(n=>n.toString(16).padStart(2,'0')).join('')}`],{cwd:new URL('..',import.meta.url),env:{...globalThis.process.env,WRANGLER_SEND_METRICS:'false'},stdio:['ignore','pipe','pipe']})
 let log='';process.stdout.on('data',v=>log+=v);process.stderr.on('data',v=>log+=v)
 for(let i=0;i<100;i++){try{if((await api('/api/health',{auth:null})).ok)return}catch{}await new Promise(r=>setTimeout(r,200))}
 throw new Error(`Local Worker did not start: ${log}`)
})
after(async()=>{process?.kill('SIGTERM');if(process)await new Promise(resolve=>process.once('exit',resolve));await rm(temp,{recursive:true,force:true})})
test('local Durable Object: authorization, pairing, receipt LWW, dedup, cascades, uploads and revocation',async()=>{
 assert.deepEqual((await (await api('/api/health',{auth:null})).json()).capabilities,{course_paths:true,drive_paths:true,semester_archive:true,ai_provider_fallback:true,ai_desktop_proxy:true,snapshot_delta:true,sync_watch:true,assignment_trash:true,shared_checkpoint:true})
 assert.equal((await api('/api/snapshot',{auth:null})).status,401)
 assert.equal((await api('/api/snapshot?cursor=0',{auth:null})).status,401)
 const publicProviders=await(await api('/api/recovery/providers',{auth:null})).json();assert.deepEqual(publicProviders,{providers:[{id:'github',enabled:false},{id:'google',enabled:false}]})
 assert.equal((await api('/api/recovery/github',{auth:null,method:'DELETE'})).status,401)
 assert.equal((await api('/api/bootstrap',{auth:null,method:'POST',body:{bootstrap_secret:'wrong',device_name:'local',client_type:'desktop'}})).status,403)
 let r=await api('/api/bootstrap',{auth:null,method:'POST',body:{bootstrap_secret:bootstrap,device_name:'local',client_type:'desktop'}});assert.equal(r.status,200);const owner=await r.json();token=owner.token;assert.ok(token)
 assert.equal((await(await api('/api/devices')).json()).devices[0].last_seen_at,owner.device.last_seen_at)
 assert.deepEqual(await(await api('/api/recovery/providers')).json(),{providers:[{id:'github',enabled:false,bound:false},{id:'google',enabled:false,bound:false}]})
 assert.equal((await api('/api/recovery/github',{method:'DELETE'})).status,200)
 assert.equal((await api('/api/bootstrap',{auth:null,method:'POST',body:{bootstrap_secret:bootstrap,device_name:'again',client_type:'desktop'}})).status,409)
 r=await api('/api/pair/start',{auth:null,method:'POST',body:{device_name:'paired',client_type:'desktop'}});const pair=await r.json();assert.ok(pair.poll_secret)
 assert.equal((await api('/api/pair/approve',{method:'POST',body:{code:pair.code}})).status,200)
 r=await api('/api/pair/poll',{auth:null,method:'POST',body:pair});const paired=await r.json();assert.equal(paired.state,'approved');assert.ok(paired.token)
 r=await api('/api/pair/poll',{auth:null,method:'POST',body:pair});assert.equal((await r.json()).state,'expired')
 let result=await sync([op('create-sem','semester','s',{name:'First'}),op('create-course','course','c',{semester_id:'s',name:'Course',code:'X'}),op('create-assignment','assignment','a',{course_id:'c',title:'A',status:'todo'})]);assert.equal(result.status,200)
 let cursor=result.data.cursor
 let delta=await(await api('/api/snapshot?cursor=0')).json()
 assert.deepEqual(delta.changes.map(row=>row.entity_id),['s','c','a'])
 assert.equal(delta.cursor,cursor);assert.equal(delta.has_more,false);assert.equal(delta.entities,undefined)
 assert.deepEqual((await(await api(`/api/snapshot?cursor=${cursor}`)).json()).changes,[])
 assert.equal((await api('/api/snapshot?cursor=-1')).status,400)
 assert.equal((await(await api('/api/snapshot?cursor=99999')).json()).entities.length,3)
 assert.equal((await sync([op('bad-archive','semester','s',{archived:7})],cursor)).status,400)
 result=await sync([op('archive-sem','semester','s',{archived:1})],cursor)
 assert.equal(result.status,200,JSON.stringify(result.data))
 const archivedSnapshot=await(await api('/api/snapshot')).json()
 assert.equal(archivedSnapshot.entities.find(row=>row.entity_type==='semester'&&row.entity_id==='s').data.archived,1)
 assert.equal(archivedSnapshot.entities.find(row=>row.entity_type==='assignment'&&row.entity_id==='a').data.title,'A')
 result=await sync([op('unarchive-sem','semester','s',{archived:0})],result.data.cursor)
 assert.equal(result.status,200)
 cursor=result.data.cursor
 const compatibleBatch=await sync([{operation_id:'legacy-path-only',changes:[]}],cursor)
 assert.equal(compatibleBatch.status,200)
 assert.deepEqual(compatibleBatch.data.acknowledged,['legacy-path-only'])
 assert.equal(compatibleBatch.data.changes.length,0)
 result=await sync([op('edit-name','semester','s',{name:'Later'})],cursor);assert.equal(result.status,200)
 result=await sync([op('edit-name','semester','s',{name:'REPLAY MUST NOT WIN'})],result.data.cursor);assert.equal(result.data.changes.length,0)
 result=await sync([op('field-title','assignment','a',{title:'Edited'}),op('field-status','assignment','a',{status:'done'})]);assert.equal(result.status,200)
 r=await api('/api/snapshot');let snapshot=await r.json();let assignment=snapshot.entities.find(e=>e.entity_id==='a');assert.equal(assignment.data.title,'Edited');assert.equal(assignment.data.status,'done')
 const noOp=await sync([op('empty-assignment-patch','assignment','a',{})],result.data.cursor)
 assert.deepEqual(noOp.data.acknowledged,['empty-assignment-patch'])
 assert.deepEqual(noOp.data.changes,[])
 const repeatedValue=await sync([op('same-title-new-operation','assignment','a',{title:'Edited'})],noOp.data.cursor)
 assert.equal(repeatedValue.status,200)
 assert.deepEqual(repeatedValue.data.acknowledged,['same-title-new-operation'])
 assert.equal(repeatedValue.data.cursor,noOp.data.cursor)
 assert.deepEqual(repeatedValue.data.changes,[])
 const trashedAt='2026-12-11T10:10:00.000Z'
 const guardedPurge={operation_id:'guarded-purge',changes:[{entity_type:'assignment',entity_id:'recyclable',data:null,require_trashed:true}]}
 await sync([op('create-recyclable','assignment','recyclable',{course_id:'c',title:'Recyclable'})])
 assert.equal((await sync([guardedPurge])).status,409)
 assert.equal((await sync([op('trash-recyclable','assignment','recyclable',{trashed_at:trashedAt})])).status,200)
 assert.equal((await sync([op('restore-recyclable','assignment','recyclable',{trashed_at:null})])).status,200)
 assert.equal((await sync([guardedPurge])).status,409)
 assert.equal((await sync([op('trash-again','assignment','recyclable',{trashed_at:trashedAt}),guardedPurge])).status,200)
 for(const [label,data] of [['blank-title',{title:'   '}],['bad-status',{status:'unknown'}],['bad-date',{due_at:'2026-02-30T10:00'}],['bad-fields',{custom_fields:{['x'.repeat(81)]:'v'}}],['bad-count',{custom_fields:Object.fromEntries(Array.from({length:41},(_,i)=>[String(i),'v']))}],['bad-null',{description:null}]])assert.equal((await sync([op(label,'assignment','a',data)])).status,400)
 assert.equal((await sync([op('empty-course','course','empty-c',{semester_id:'s',name:'   '})])).status,400)
 assert.equal((await sync([op('wrong-role','link','invalid-link',{assignment_id:'a',file_id:'missing',role:'unknown'})])).status,400)
 assert.equal((await sync([op('bad-path','course','c',{folder_path:'/private/path'})])).status,400)
 assert.equal((await sync([op('portable-file','file','portable-file',{name:'Notes.pdf',course_path:'course://c/第一章/Notes.pdf'})])).status,200)
 for(const [index,reference]of ['/private/file.pdf','C:\\private\\file.pdf','course://c/../file.pdf','course://c//file.pdf','course://c/dir\\file.pdf','course://missing/file.pdf'].entries())assert.equal((await sync([op(`invalid-course-path-${index}`,'file','portable-file',{course_path:reference})])).status,400)
 assert.equal((await(await api('/api/snapshot')).json()).entities.find(e=>e.entity_id==='portable-file').data.course_path,'course://c/第一章/Notes.pdf')
 const commonData = { course_id: 'c', file_id: 'portable-file', kind: 'textbook', label: 'Book' }
 const common = (id, data) => op(id, 'common_file', 'c:portable-file', data)
 const added = await sync([common('common-add', commonData)])
 const removed = await sync([common('common-remove', null)], added.data.cursor)
 assert.equal(removed.status, 200)
 const stale = await sync([common('common-stale', commonData)], added.data.cursor)
 assert.equal(stale.data.changes.at(-1).data, null)
 const partial = await sync([common('common-label', { label: 'stale' })], removed.data.cursor)
 assert.deepEqual(partial.data.changes, [])
 const restored = await sync([common('common-restore', commonData)], removed.data.cursor)
 assert.deepEqual(restored.data.changes.at(-1).data, commonData)
 const offline = await sync([common('common-off', null), common('common-on', commonData)], restored.data.cursor)
 assert.deepEqual(offline.data.changes.map(row => row.data), [null, commonData])
 assert.equal((await sync([op('portable-file-clear','file','portable-file',{course_path:null})])).status,200)
 const driveReference='drive://我的云端硬盘/资料/Notes.pdf'
 assert.equal((await sync([op('drive-file','file','drive-file',{name:'Notes.pdf',drive_path:driveReference})])).status,200)
 assert.equal((await(await api('/api/snapshot')).json()).entities.find(e=>e.entity_id==='drive-file').data.drive_path,driveReference)
 for(const [index,drive_path]of ['C:\\Drive\\file.pdf','/private/file.pdf','drive://../file.pdf','drive:///file.pdf','drive://dir\\file.pdf'].entries())assert.equal((await sync([op(`invalid-drive-path-${index}`,'file','drive-file',{drive_path})])).status,400)
 assert.equal((await sync([op('device-root-privacy','setting','drive_desktop_root',{value:'/private/mount'})])).status,400)
 assert.equal((await sync([op('switch-drive-to-course','file','drive-file',{drive_path:null,course_path:'course://c/Notes.pdf'})])).status,200)
 assert.equal((await sync([op('switch-course-to-drive','file','drive-file',{drive_path:driveReference,course_path:null})])).status,200)
 assert.equal((await sync([op('legacy-client-switch-to-course','file','drive-file',{course_path:'course://c/Notes.pdf'})])).status,200)
 assert.equal((await(await api('/api/snapshot')).json()).entities.find(e=>e.entity_id==='drive-file').data.drive_path,null)
 assert.equal((await sync([op('portable-course','course','portable-course',{semester_id:'s',name:'Portable'}),op('portable-orphan','file','portable-orphan',{name:'Shared.pdf',course_path:'course://portable-course/Shared.pdf'})])).status,200)
 assert.equal((await sync([op('portable-course-delete','course','portable-course',null)])).status,200)
 assert.equal((await(await api('/api/snapshot')).json()).entities.find(e=>e.entity_id==='portable-orphan').data.course_path,null)


 const rollback=await sync([op('rollback-first','semester','should-rollback',{name:'Atomic'}),op('rollback-bad','course','bad-atomic',{semester_id:'absent',name:'Invalid'})]);assert.equal(rollback.status,400)
 assert.equal((await(await api('/api/snapshot')).json()).entities.some(e=>e.entity_id==='should-rollback'),false)
 assert.equal((await sync([op('bad-parent','course','invalid',{semester_id:'absent',name:'Invalid'})])).status,400)
 assert.equal((await sync([op('private-provider','provider','p',{api_key:'not-a-real-key'})])).status,400)
 const routingId='assignment_fallback_provider_ids'
 const fallbackOrder=JSON.stringify(['backup-2','backup-1'])
 assert.equal((await sync([op('fallback-order','ai_setting',routingId,{value:fallbackOrder})])).status,200)
 for(const [index,value] of ['invalid','{}','["a","a"]','["a","b","c","d","e"]','["/private/path"]'].entries())
   assert.equal((await sync([op(`invalid-fallback-${index}`,'ai_setting',routingId,{value})])).status,400)
 assert.equal((await(await api('/api/snapshot')).json()).entities.find(e=>e.entity_id===routingId).data.value,fallbackOrder)

 const importIdentity={module_id:'external.example.source',account_key:'account',remote_course_id:'remote-course'}
 const importBaseline={id:'remote-assignment',course_id:'remote-course',title:'Source task',description:'Description',due_at:null,status:'unknown',url:'https://source.example.test/task'}
 const importRow={...importIdentity,remote_assignment_id:'remote-assignment',assignment_id:'a',baseline:JSON.stringify(importBaseline)}
 assert.equal((await sync([op('import-map','import_course_map','map',{...importIdentity,course_id:'c'}),op('import-link','import_link','source-link',importRow),op('import-ignore','import_ignored','source-ignore',{...importRow,assignment_id:undefined})])).status,200)
 assert.equal((await sync([op('duplicate-import-map','import_course_map','map-copy',{...importIdentity,course_id:'c'})])).status,400)
 assert.equal((await sync([op('duplicate-import-link','import_link','link-copy',importRow)])).status,400)
 for(const [label,data]of [['key',{account_key:'x'.repeat(121)}],['control',{module_id:'bad\nmodule'}],['baseline',{baseline:'[]'}],['identity',{baseline:JSON.stringify({...importBaseline,id:'other'})}],['private-field',{baseline:JSON.stringify({...importBaseline,path:'/device/private'})}],['invalid-date',{baseline:JSON.stringify({...importBaseline,due_at:'2026-02-30T12:00:00'})}],['provider-key',{baseline:JSON.stringify({...importBaseline,api_key:'synthetic'})}]])assert.equal((await sync([op(`invalid-import-${label}`,'import_link','source-link',data)])).status,400)
 // A paginated first desktop baseline pauses snapshot scheduling and preserves legacy occurrence IDs.
 let baselineResponse=await api('/api/sync',{method:'POST',body:{cursor:0,operations:[],baseline:'begin'}});assert.equal(baselineResponse.status,200)
 snapshot=await(await api('/api/snapshot')).json();assert.equal(snapshot.pending_baselines.length,1);assert.equal(snapshot.pending_baselines[0].device_id,owner.device.id);assert.equal(snapshot.pending_baselines[0].name,'local');assert.ok(Number.isFinite(Date.parse(snapshot.pending_baselines[0].started_at)))
 delta=await(await api(`/api/snapshot?cursor=${snapshot.cursor}`)).json()
 assert.deepEqual(delta.changes,[]);assert.deepEqual(delta.pending_baselines,snapshot.pending_baselines)
 assert.equal((await api('/api/recurring/action',{method:'POST',body:{action:'generate'}})).status,409)
 const recurrence={course_id:'c',name:'Migrated',title_template:'Item {num}',rule_json:JSON.stringify({version:1,kind:'custom_dates',dates:['2025-01-01T09:00:00','2025-01-02T09:00:00']}),due_rule_json:JSON.stringify({version:1,kind:'none'}),max_occurrences:2,status:'active',timezone:'UTC'}
 result=await sync([op('series-import','recurring_series','legacy-series',recurrence)]);assert.equal(result.status,200)
 snapshot=await(await api('/api/snapshot')).json();assert.equal(snapshot.entities.filter(e=>e.entity_type==='recurring_occurrence').length,0)
 const migrated=op('node-import','recurring_occurrence','old-node',{series_id:'legacy-series',sequence_no:1,scheduled_at:'2025-01-01T09:00:00',due_at:null,state:'generated',assignment_id:'a',overridden:1})
 assert.equal((await sync([migrated])).status,200);assert.equal((await sync([migrated])).status,200)
 assert.equal((await sync([op('node-import-2','recurring_occurrence','old-node-two',{series_id:'legacy-series',sequence_no:2,scheduled_at:'2025-01-02T09:00:00',due_at:null,state:'planned',assignment_id:null,overridden:0})])).status,200)
 snapshot=await(await api('/api/snapshot')).json();assert.equal(snapshot.entities.filter(e=>e.entity_type==='assignment'&&e.data).length,1)
 baselineResponse=await api('/api/sync',{method:'POST',body:{cursor:0,operations:[],baseline:'complete'}});assert.equal(baselineResponse.status,200)
 assert.ok((await baselineResponse.json()).changes.some(row=>row.entity_id==='assignment:old-node-two'))
 snapshot=await(await api('/api/snapshot')).json();assert.equal(snapshot.entities.filter(e=>e.entity_type==='assignment'&&e.data).length,2);assert.equal(snapshot.entities.find(e=>e.entity_id==='old-node').data.assignment_id,'a');assert.ok(snapshot.entities.find(e=>e.entity_id==='old-node-two').data.assignment_id)
 assert.deepEqual(snapshot.pending_baselines,[])
 // Every change page is ordered and resumable, including changes made during a baseline.
 const pages=[];let pageCursor=0,hasMore=true
 while(hasMore){const response=await api('/api/sync',{method:'POST',body:{cursor:pageCursor,operations:[],limit:2}});assert.equal(response.status,200);const page=await response.json();assert.ok(page.changes.length<=2);for(const change of page.changes){assert.ok(change.seq>pageCursor);pageCursor=change.seq;pages.push(change)}assert.equal(page.cursor,pageCursor);hasMore=page.has_more}
 assert.equal(new Set(pages.map(change=>change.seq)).size,pages.length);assert.equal(pageCursor,snapshot.cursor)
 // A logical batch rolls back if association validation fails and can safely replay after acceptance.
 const atomic={operation_id:'reviewed-batch',changes:[{entity_type:'assignment',entity_id:'reviewed-a',data:{course_id:'c',title:'Reviewed'}},{entity_type:'link',entity_id:'reviewed-l',data:{assignment_id:'reviewed-a',file_id:'reviewed-file',role:'prompt'}},{entity_type:'history',entity_id:'reviewed-h',data:{file_id:'reviewed-file',link_id:'reviewed-l',assignment_id:'reviewed-a',assignment_title:'Reviewed',event_type:'linked',file_name:'reviewed.pdf'}}]}
 assert.equal((await sync([atomic],pageCursor)).status,400)
 assert.equal((await(await api('/api/snapshot')).json()).entities.some(row=>row.entity_id==='reviewed-a'),false)
 assert.equal((await sync([op('review-file','file','reviewed-file',{name:'reviewed.pdf'})],pageCursor)).status,200)
 const reviewed=await sync([atomic],pageCursor);assert.equal(reviewed.status,200)
 const replayed=await sync([atomic],reviewed.data.cursor);assert.equal(replayed.status,200);assert.deepEqual(replayed.data.acknowledged,['reviewed-batch']);assert.deepEqual(replayed.data.changes,[])
 assert.equal((await sync([op('review-remove','assignment','reviewed-a',null)],reviewed.data.cursor)).status,200)
 const start=(await(await api('/api/snapshot')).json()).cursor
 let end=start
 const ids=[]
 for(let batch=0;batch<5;batch++){
  const operation_id='wide-batch-'+batch;ids.push(operation_id)
  const changes=Array.from({length:100},(_,i)=>({entity_type:'assignment',entity_id:`wide-${batch}-${i}`,data:{course_id:'c',title:'Synthetic',source_text:'课'.repeat(1500)+'"'.repeat(250)}}))
  const written=await sync([{operation_id,changes}],end)
  assert.equal(written.status,200);assert.deepEqual(written.data.acknowledged,[operation_id]);end=written.data.cursor
 }
 const bytesLimit=2*1024*1024
 let wideCursor=start,more=true,received=0
 while(more){
  const operations=wideCursor===start?ids.map(operation_id=>({operation_id,changes:[]})):[]
  const response=await api('/api/sync',{method:'POST',body:{cursor:wideCursor,limit:500,operations}});assert.equal(response.status,200)
  const raw=await response.text();assert.ok(Buffer.byteLength(raw)<=bytesLimit)
  const widePage=JSON.parse(raw);assert.deepEqual(widePage.acknowledged,operations.map(row=>row.operation_id))
  assert.ok(widePage.changes.length>0)
  for(const row of widePage.changes){assert.equal(row.seq,++wideCursor);assert.match(row.entity_id,/^wide-/);received++}
  assert.equal(widePage.cursor,wideCursor);more=widePage.has_more
 }
 assert.equal(wideCursor,end);assert.equal(received,500)
 // JSON encoding can make legal fields nearly fill a response. ACKs still fit on their own.
 const escaped='\u0001'.repeat(100_000)
 const nearLimit=op('near-limit','assignment','near-limit',{
  course_id:'c',title:'Synthetic large row',description:escaped,source_text:escaped,
  submission_notes:escaped,submission_label:'\u0001'.repeat(31_000),
 })
 const near=await sync([nearLimit],end)
 assert.equal(near.status,200)
 const acks=Array.from({length:100},(_,i)=>({operation_id:'\u0002'.repeat(197)+String(i).padStart(3,'0'),changes:[]}))
 const ackOnlyResponse=await api('/api/sync',{method:'POST',body:{cursor:end,operations:acks}})
 assert.equal(ackOnlyResponse.status,200)
 const ackOnly=await ackOnlyResponse.json()
 assert.equal(ackOnly.cursor,end)
 assert.deepEqual(ackOnly.acknowledged,acks.map(row=>row.operation_id))
 assert.deepEqual(ackOnly.changes,[])
 assert.equal(ackOnly.has_more,true)
 const next=await sync([],ackOnly.cursor)
 assert.equal(next.status,200)
 assert.equal(next.data.cursor,near.data.cursor)
 assert.deepEqual(next.data.changes.map(row=>row.entity_id),['near-limit'])
 assert.equal(next.data.has_more,false)
 const invalid=await sync([op('merged-limit','assignment','near-limit',{submission_label:escaped})],near.data.cursor)
 assert.equal(invalid.status,413)
 assert.equal(invalid.data.error,'Entity exceeds sync response limit')
 assert.equal((await sync([],near.data.cursor)).data.cursor,near.data.cursor)
 // A second desktop's full baseline cannot overwrite the cloud scheduler's fields,
 // but must retain an offline skip and override for an existing occurrence.
 const generated=snapshot.entities.find(e=>e.entity_id==='old-node-two').data
 assert.equal((await api('/api/sync',{auth:paired.token,method:'POST',body:{cursor:0,operations:[],baseline:'begin'}})).status,200)
 const skipImport=op('existing-skip-import','recurring_occurrence','old-node-two',{...generated,series_id:'stale-series',sequence_no:99,scheduled_at:'2020-01-01T00:00:00',state:'skipped',assignment_id:null,overridden:1})
 assert.equal((await api('/api/sync',{auth:paired.token,method:'POST',body:{cursor:0,operations:[skipImport]}})).status,200)
 snapshot=await(await api('/api/snapshot')).json();const skipped=snapshot.entities.find(e=>e.entity_id==='old-node-two').data
 assert.equal(skipped.state,'skipped');assert.equal(skipped.assignment_id,null);assert.equal(skipped.overridden,1);assert.equal(skipped.sequence_no,generated.sequence_no);assert.equal(skipped.scheduled_at,generated.scheduled_at);assert.equal(skipped.series_id,generated.series_id)
 assert.equal((await api('/api/sync',{auth:paired.token,method:'POST',body:{cursor:0,operations:[],baseline:'complete'}})).status,200)
 assert.equal((await sync([op('cannot-reassign-occurrence','recurring_occurrence','old-node',{state:'skipped',assignment_id:generated.assignment_id})])).status,400)
 const deleteGenerated={operation_id:'delete-generated',changes:[{entity_type:'assignment',entity_id:'a',data:null},{entity_type:'recurring_occurrence',entity_id:'old-node',data:{state:'skipped',assignment_id:null}}]}
 assert.equal((await sync([deleteGenerated])).status,200);assert.equal((await sync([deleteGenerated])).status,200)
 snapshot=await(await api('/api/snapshot')).json();assert.equal(snapshot.entities.find(e=>e.entity_id==='old-node').data.state,'skipped');assert.equal(snapshot.entities.find(e=>e.entity_id==='old-node').data.assignment_id,null)
 assert.equal(snapshot.entities.find(e=>e.entity_id==='source-link').data,null);assert.ok(snapshot.entities.find(e=>e.entity_id==='source-ignore').data)
 assert.equal((await sync([op('file-create','file','f',{name:'notes.txt',mime:'text/plain',size:null,cloud_version:null})])).status,200)
 for(const [index,size]of [-1,1.2,'12'].entries())assert.equal((await sync([op(`invalid-size-${index}`,'file','f',{size})])).status,400)
 assert.equal((await api('/api/files/f/content',{method:'PUT',headers:{'Content-Type':'text/plain'}})).status,400)
 assert.equal((await api('/api/files/f/content',{auth:null})).status,401)
 r=await fetch(base+'/api/files/f/content',{method:'PUT',headers:{Authorization:`Bearer ${token}`,'X-Upload-Confirmed':'true','Content-Type':'text/plain'},body:'confirmed bytes'});assert.equal(r.status,200)
 assert.equal((await sync([op('cannot-clear-version','file','f',{cloud_version:null})])).status,400)
 assert.equal((await sync([op('unknown-size-cannot-clear-version','file','f',{name:'notes.txt',mime:'text/plain',size:null,cloud_version:null})])).status,400)
 assert.equal((await sync([op('metadata-edit-preserves-upload','file','f',{name:'renamed.txt',size:null})])).status,200)
 r=await api('/api/files/f/content');assert.equal(await r.text(),'confirmed bytes')
 const headers={Authorization:`Bearer ${token}`,'X-Upload-Confirmed':'true','Content-Type':'application/octet-stream'}
 const bytes=new Uint8Array(8*1024*1024).fill(117)
 r=await fetch(base+'/api/files/f/content',{method:'PUT',headers,body:bytes})
 assert.equal(r.status,200)
 assert.deepEqual(new Uint8Array(await (await api('/api/files/f/content')).arrayBuffer()),bytes)
 r=await fetch(base+'/api/files/f/content',{method:'PUT',headers,body:new ReadableStream({start(controller){controller.enqueue(new Uint8Array([2,3,5]));controller.close()}}),duplex:'half'})
 assert.equal(r.status,200)
 assert.deepEqual(new Uint8Array(await (await api('/api/files/f/content')).arrayBuffer()),new Uint8Array([2,3,5]))
 r=await fetch(base+'/api/files/f/content',{method:'PUT',headers,body:new Uint8Array(20*1024*1024+1)})
 assert.equal(r.status,413)
 assert.deepEqual(new Uint8Array(await (await api('/api/files/f/content')).arrayBuffer()),new Uint8Array([2,3,5]))
 assert.equal((await api('/api/files/f/content',{method:'DELETE'})).status,200)
 assert.equal((await api('/api/files/f/content')).status,404)
 assert.equal((await sync([op('last-semester','semester','s',null)])).status,409)
 assert.equal((await sync([op('retained-semester','semester','retained',{name:'Keep'})])).status,200)
 result=await sync([op('delete-sem','semester','s',null),op('stale','assignment','a',{title:'Resurrection'})]);assert.equal(result.status,200)
 snapshot=await(await api('/api/snapshot')).json();for(const id of ['s','c','a'])assert.equal(snapshot.entities.find(e=>e.entity_id===id).data,null)
 assert.equal(snapshot.entities.find(e=>e.entity_id==='map').data,null);assert.ok(snapshot.entities.find(e=>e.entity_id==='source-ignore').data)
 assert.equal((await api('/api/sync',{auth:paired.token,method:'POST',body:{cursor:0,operations:[],baseline:'begin'}})).status,200)
 // Leave overdue work behind when a different device abandons its baseline.
 const scheduledPlan={...recurrence,course_id:'scheduled-course',max_occurrences:1,rule_json:JSON.stringify({version:1,kind:'custom_dates',dates:['2025-01-01T09:00:00']})}
 const seed=await sync([op('scheduled-course','course','scheduled-course',{semester_id:'retained',name:'Scheduled'}),op('scheduled-plan','recurring_series','scheduled-plan',scheduledPlan)],snapshot.cursor)
 assert.equal(seed.status,200)
 assert.equal((await api(`/api/devices/${paired.device.id}`,{method:'DELETE'})).status,200)
 const poll=await sync([],seed.data.cursor)
 assert.equal(poll.status,200)
 assert.deepEqual(poll.data.changes,[])
 const unrelated=await sync([op('unrelated-setting','setting','naming_template',{value:'{name}'})],poll.data.cursor)
 assert.equal(unrelated.status,200)
 assert.deepEqual(unrelated.data.changes.map(row=>row.entity_type),['setting'])
 const replay=await sync([op('scheduled-plan','recurring_series','scheduled-plan',scheduledPlan)],unrelated.data.cursor)
 assert.equal(replay.status,200)
 assert.deepEqual(replay.data.changes,[])
 const scheduled=await fetch(base+'/cdn-cgi/local/scheduled?cron='+encodeURIComponent('*/15 * * * *'))
 assert.equal(scheduled.status,200,await scheduled.text())
 const generatedByCron=await sync([],replay.data.cursor)
 assert.equal(generatedByCron.status,200)
 assert.ok(generatedByCron.data.changes.some(row=>row.entity_id==='assignment:recurring:scheduled-plan:1'),JSON.stringify(generatedByCron.data.changes.map(row=>row.entity_id)))
 const generatedOnEdit=await sync([op('immediate-plan','recurring_series','immediate-plan',scheduledPlan)],generatedByCron.data.cursor)
 assert.equal(generatedOnEdit.status,200)
 assert.ok(generatedOnEdit.data.changes.some(row=>row.entity_id==='assignment:recurring:immediate-plan:1'))
 assert.deepEqual((await(await api('/api/snapshot')).json()).pending_baselines,[])
 assert.equal((await api('/api/snapshot',{auth:paired.token})).status,401)
 assert.equal((await api('/api/does-not-exist')).status,404)
 const unavailable=await fetch(base+'/api/recovery/github/start',{redirect:'manual'});assert.equal(unavailable.status,303);assert.equal(new URL(unavailable.headers.get('location')).searchParams.get('auth_error'),'unavailable');assert.match(unavailable.headers.get('set-cookie'),/Max-Age=0/)
 r=await api('/api/pair/start',{auth:null,method:'POST',body:{device_name:'browser',client_type:'web'}});const web=await r.json();await api('/api/pair/approve',{method:'POST',body:{code:web.code}})
 r=await api('/api/pair/poll',{auth:null,method:'POST',body:web});const cookie=r.headers.get('set-cookie');assert.match(cookie,/HttpOnly/);assert.match(cookie,/Secure/);assert.match(cookie,/SameSite=Lax/);assert.equal((await r.json()).token,undefined)
 assert.equal((await api('/api/logout',{auth:null,method:'POST',headers:{Cookie:cookie}})).status,403)
 const multiCookie='other=one; '+cookie.split(';')[0];assert.equal((await api('/api/devices',{auth:null,headers:{Cookie:multiCookie}})).status,200)
 assert.equal((await api('/api/recovery/google',{auth:null,method:'DELETE',headers:{Cookie:multiCookie,Origin:'https://cross-origin.example'}})).status,403)
 assert.equal((await api('/api/logout',{method:'POST',headers:{Origin:'https://cross-origin.example'}})).status,403)
 let limited=false;for(let i=0;i<14;i++){const response=await api('/api/pair/start',{auth:null,method:'POST',body:{device_name:'rate-test',client_type:'desktop'}});if(response.status===429)limited=true}assert.equal(limited,true)
 // Credential endpoints require authorization and same-origin writes; keys stay outside snapshots.
 assert.equal((await api('/api/ai/credentials',{auth:null})).status,401)
 const credentialPath='/api/ai/providers/web-provider/credential'
 const webCredential=(path,method,body)=>api(path,{auth:null,method,body,headers:{Cookie:multiCookie,Origin:base}})
 const ephemeralKey=crypto.randomUUID()
 const providerTarget={kind:'deepseek',base_url:'https://provider.invalid/v1'}
 const credentialBody={...providerTarget,api_key:ephemeralKey}
 assert.equal((await sync([op('web-provider','provider','web-provider',{name:'Web',...providerTarget,model:'deepseek-flash'})])).status,200)
 assert.equal((await api(credentialPath,{auth:null,method:'PUT',body:credentialBody})).status,401)
 assert.equal((await api(credentialPath,{method:'PUT',body:credentialBody,headers:{Origin:'https://cross-origin.example'}})).status,403)
 assert.equal((await api(credentialPath,{auth:null,method:'PUT',body:credentialBody,headers:{Cookie:cookie}})).status,403)
 assert.equal((await api(credentialPath,{method:'PUT',body:credentialBody,headers:{Origin:base}})).status,403)
 assert.equal((await api(credentialPath,{method:'DELETE',headers:{Origin:base}})).status,403)
 assert.equal((await webCredential('/api/ai/providers/missing/credential','PUT',credentialBody)).status,404)
 assert.equal((await webCredential(credentialPath,'PUT',{...providerTarget,api_key:''})).status,400)
 assert.equal((await webCredential(credentialPath,'PUT',{...providerTarget,api_key:'x'.repeat(9000)})).status,413)
 r=await webCredential(credentialPath,'PUT',{...credentialBody,base_url:'https://PROVIDER.invalid:443/v1/'});assert.equal(r.status,200);assert.deepEqual(await r.json(),{provider_id:'web-provider',has_key:true,post_quantum:true})
 r=await api('/api/ai/credentials');assert.equal(r.status,200);assert.deepEqual((await r.json()).credentials['web-provider'],{...providerTarget,has_key:true,post_quantum:true})
 const upgradePath=credentialPath+'/upgrade'
 assert.equal((await api(upgradePath,{method:'POST',body:providerTarget,headers:{Origin:base}})).status,403)
 r=await webCredential(upgradePath,'POST',providerTarget)
 assert.equal(r.status,200);assert.deepEqual(await r.json(),{provider_id:'web-provider',has_key:true,post_quantum:true,upgraded:false})
 assert.equal((await sync([op('route-web-provider','ai_setting','assignment_provider_id',{value:'web-provider'})])).status,200)
 const desktopConfig='/api/ai/desktop/config', desktopAnalyze='/api/ai/desktop/analyze'
 assert.equal((await api(desktopConfig,{auth:null})).status,401)
 assert.equal((await api(desktopConfig,{auth:null,headers:{Cookie:multiCookie}})).status,403)
 assert.equal((await api(desktopConfig,{auth:null,headers:{Cookie:`__Host-homework_session=${token}`}})).status,403)
 assert.equal((await api(desktopConfig,{auth:paired.token})).status,401)
 const cloudConfig=await(await api(desktopConfig)).json()
 assert.equal(cloudConfig.assignment_provider_id,'web-provider')
 assert.deepEqual(cloudConfig.providers.find(row=>row.id==='web-provider'),{id:'web-provider',name:'Web',model:'deepseek-flash',...providerTarget,has_key:true,needs_credential_upgrade:false})
 assert.ok(!JSON.stringify(cloudConfig).includes(ephemeralKey))
 const payload={text:'Example',provider_ids:['unknown']}
 assert.equal((await api(desktopAnalyze,{auth:null,method:'POST',body:payload,headers:{Cookie:multiCookie,Origin:base}})).status,403)
 const form=()=>{const data=new FormData();data.append('input',JSON.stringify(payload));data.append('attachments',new Blob(['example']), 'private-notice.png');return data}
 r=await fetch(base+desktopAnalyze,{method:'POST',headers:{Authorization:`Bearer ${token}`},body:form()})
 assert.equal(r.status,400);assert.match((await r.json()).error,/请先确认/)
 r=await fetch(base+desktopAnalyze,{method:'POST',headers:{Authorization:`Bearer ${token}`,'X-AI-Upload-Confirmed':'true'},body:form()})
 assert.equal(r.status,400);assert.match((await r.json()).error,/识别服务商有变更/)
 assert.ok(!(await(await api('/api/snapshot')).text()).includes('private-notice.png'))
 assert.equal((await sync([op('edit-web-provider-model','provider','web-provider',{model:'deepseek-v4-flash'})])).status,200)
 assert.equal((await(await api('/api/ai/credentials')).json()).credentials['web-provider'].has_key,true)
 const changedTarget={...providerTarget,base_url:'https://other-provider.invalid/v1'}
 assert.equal((await sync([op('edit-web-provider-target','provider','web-provider',changedTarget)])).status,200)
 assert.deepEqual((await(await api('/api/ai/credentials')).json()).credentials['web-provider'],{...changedTarget,has_key:false,post_quantum:false})
 assert.equal((await webCredential(credentialPath,'PUT',credentialBody)).status,409)
 assert.ok(!(await(await api('/api/snapshot')).text()).includes(ephemeralKey))
 r=await webCredential(credentialPath,'DELETE');assert.equal(r.status,200);assert.deepEqual(await r.json(),{provider_id:'web-provider',has_key:false,post_quantum:false})
 assert.equal((await(await api('/api/ai/credentials')).json()).credentials['web-provider'].has_key,false)
 let credentialLimited=false;for(let i=0;i<14;i++){if((await webCredential(credentialPath,'DELETE')).status===429)credentialLimited=true}assert.equal(credentialLimited,true)
 assert.equal((await sync([op('system-appearance','setting','theme',{value:'system'})])).status,200)
 assert.equal((await(await api('/api/snapshot')).json()).entities.find(row=>row.entity_type==='setting'&&row.entity_id==='theme').data.value,'system')
 assert.equal((await sync([op('invalid-appearance','setting','theme',{value:'unexpected-css'})])).status,400)
 const watchUrl=base.replace(/^http/,'ws')+'/api/sync/watch'
 assert.equal((await api('/api/sync/watch',{auth:null})).status,401)
 assert.equal((await api('/api/sync/watch')).status,426)
 const crossOrigin=await new Promise((resolve,reject)=>{
   get(base+'/api/sync/watch',{headers:{Cookie:multiCookie,Origin:'https://cross-origin.example',Upgrade:'websocket',Connection:'Upgrade','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':'dGhlIHNhbXBsZSBub25jZQ=='}},response=>{
     response.resume()
     resolve(response.statusCode)
   }).on('error',reject).on('upgrade',(_response,socket)=>{socket.destroy();resolve(101)})
 })
 assert.equal(crossOrigin,403)
 const desktop=new WebSocket(watchUrl,{headers:{Authorization:`Bearer ${token}`}})
 const browser=new WebSocket(watchUrl,{headers:{Cookie:multiCookie,Origin:base}})
 const signal=AbortSignal.timeout(12_000)
 const desktopFeed=on(desktop,'message',{signal}),browserFeed=on(browser,'message',{signal})
 const message=async feed=>(await feed.next()).value[0].data
 try {
   const connected=JSON.parse(await message(desktopFeed))
   assert.deepEqual(JSON.parse(await message(browserFeed)),connected)
   assert.deepEqual(Object.keys(connected).sort(),['baseline_changed','cursor'])
   assert.equal((await sync([],connected.cursor)).status,200)
   desktop.send('ping')
   assert.equal(await message(desktopFeed),'pong','empty pulls do not notify subscribers')
   assert.equal((await sync([op('watch-rollback','assignment','invalid-watch-assignment',{course_id:'missing',title:'Invalid'})],connected.cursor)).status,400)
   desktop.send('ping')
   assert.equal(await message(desktopFeed),'pong','rolled back writes do not notify subscribers')
   const change=await sync([op('watch-commit','setting','theme',{value:'dark'})],connected.cursor)
   assert.equal(change.status,200)
   assert.deepEqual(JSON.parse(await message(desktopFeed)),{cursor:change.data.cursor})
   assert.deepEqual(JSON.parse(await message(browserFeed)),{cursor:change.data.cursor})
   assert.deepEqual((await(await api(`/api/snapshot?cursor=${connected.cursor}`,{auth:null,headers:{Cookie:multiCookie}})).json()).changes.map(row=>row.data),[{value:'dark'}])
   assert.equal((await api('/api/sync',{method:'POST',body:{cursor:change.data.cursor,operations:[],baseline:'begin'}})).status,200)
   assert.deepEqual(JSON.parse(await message(browserFeed)),{cursor:change.data.cursor,baseline_changed:true})
   const closed=once(desktop,'close',{signal})
   assert.equal((await api('/api/logout',{method:'POST'})).status,200)
   assert.equal((await closed)[0].code,4401)
   assert.deepEqual(JSON.parse(await message(browserFeed)),{cursor:change.data.cursor,baseline_changed:true})
   assert.deepEqual((await(await api('/api/snapshot',{auth:null,headers:{Cookie:cookie}})).json()).pending_baselines,[])
 } finally {
   await desktopFeed.return()
   await browserFeed.return()
   desktop.close()
   browser.close()
 }
})


test('appearance HTML and manifest are selected per request, never reused through conditional caching',async()=>{
 for(const [theme,color]of [['light','#f5f7fa'],['dark','#1b1b1b']]){
  const headers={Cookie:`other=value; homeworkbook_theme=${theme}`,Accept:'text/html','If-None-Match':'"stale-index"'}
  const response=await fetch(base+'/',{headers});assert.equal(response.status,200)
  assert.match(response.headers.get('cache-control'),/private, no-store/);assert.equal(response.headers.get('etag'),null)
  const html=await response.text();assert.ok(!html.includes('data-status-bar='));assert.ok(html.includes('data-appearance-rendered="true"'));assert.ok(html.includes(`name="theme-color" content="${color}"`));assert.ok(!html.includes('name="apple-mobile-web-app-status-bar-style"'))
  const manifest=await fetch(base+`/manifest.webmanifest?theme=${theme}&v=3`,{headers:{Cookie:'homeworkbook_theme=light','If-None-Match':'"stale-manifest"'}})
  assert.equal(manifest.status,200);assert.match(manifest.headers.get('cache-control'),/private, no-store/)
  const json=await manifest.json();assert.equal(json.id,'/');assert.equal(json.theme_color,color);assert.equal(json.background_color,color)
  const head=await fetch(base+`/manifest.webmanifest?theme=${theme}`,{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'')
 }
 const invalid=await fetch(base+'/',{headers:{Cookie:'homeworkbook_theme=darkevil'}});assert.ok((await invalid.text()).includes('data-theme="light"'))
})
