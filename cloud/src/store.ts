import { entityTypes, oversizedSyncTextField, syncLimits, type CloudSnapshot, type EntityType, type SyncEntity, type SyncMutation } from '../../src/sync/protocol'

export function validDriveId(value: unknown): value is string { return typeof value === 'string' && /^[-_A-Za-z0-9]{10,180}$/.test(value) }
export function validResourceKey(value: unknown): value is string | undefined { return value === undefined || typeof value === 'string' && value.length <= 256 && /^[-_A-Za-z0-9]*$/.test(value) }

type SyncPosition = { cursor: number; beforeBatch: number }

export class ApiError extends Error { constructor(public status: number, message: string) { super(message) } }
export interface EntityStore {
  listLive(types: readonly EntityType[]): SyncEntity[]
  read(type: EntityType, id: string): SyncEntity | undefined
  commit(operationId: string, changes: SyncMutation[], position?: SyncPosition): boolean
}
const fields: Record<EntityType, string[]> = {
  semester: ['name','archived'], course: ['semester_id','name','code'],
  assignment: ['course_id','title','description','due_at','status','submission_label','submission_url','submission_notes','source_name','source_text','created_at','updated_at','custom_fields','trashed_at'],
  file: ['name','mime','size','cloud_version','drive_id','drive_resource_key','drive_unavailable','course_path','drive_path'], link: ['assignment_id','file_id','role','page','chapter','problem','note'],
  common_file: ['course_id','file_id','kind','label'], module_file_link: ['module_id','owner_type','owner_id','owner_label','file_id','role','note','created_at'],
  setting: ['value'], module_state: ['enabled'], provider: ['name','kind','base_url','model'], ai_setting: ['value'],
  recurring_series: ['course_id','name','title_template','description','submission_label','submission_url','submission_notes','rule_json','due_rule_json','max_occurrences','end_at','status','created_at','updated_at','timezone'],
  recurring_occurrence: ['series_id','sequence_no','scheduled_at','due_at','state','assignment_id','overridden','created_at','updated_at'],
  calendar: ['semester_id','week1_start_date','updated_at'],
  history: ['file_id','link_id','assignment_id','assignment_title','event_type','file_name','occurred_at'],
  import_course_map: ['module_id','account_key','remote_course_id','course_id'],
  import_link: ['module_id','account_key','remote_course_id','remote_assignment_id','assignment_id','baseline'],
  import_ignored: ['module_id','account_key','remote_course_id','remote_assignment_id','baseline'],
}
const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text).byteLength
const responseTooLarge = () => new ApiError(413, 'Sync entry exceeds response limit')
const wirePrefix = (type: SqlStorageValue, id: SqlStorageValue, seq: SqlStorageValue) =>
  `{"entity_type":${JSON.stringify(type)},"entity_id":${JSON.stringify(id)},"seq":${seq},"data":`
type PendingBaselines = NonNullable<CloudSnapshot['pending_baselines']>
const builtins = ['builtin.ai.assignment-import', 'builtin.assignment.recurring']
const parents: Partial<Record<EntityType, [string, EntityType][]>> = {
  course: [['semester_id','semester']], assignment: [['course_id','course']], link: [['assignment_id','assignment'],['file_id','file']],
  common_file: [['course_id','course'],['file_id','file']], module_file_link: [['file_id','file']],
  recurring_series: [['course_id','course']], recurring_occurrence: [['series_id','recurring_series'],['assignment_id','assignment']], calendar: [['semester_id','semester']],
  import_course_map: [['course_id','course']], import_link: [['assignment_id','assignment']],
}
const cascadeEdges = new Map<EntityType, { type: EntityType; field: string }[]>()
for (const type of entityTypes) {
  const references = [...parents[type] ?? []]
  if (type === 'module_file_link') references.push(['owner_id', 'recurring_series'])
  for (const [field, parent] of references) {
    const edges = cascadeEdges.get(parent) ?? []
    edges.push({type, field})
    cascadeEdges.set(parent, edges)
  }
}
export class SqlEntityStore implements EntityStore {
  constructor(private storage: DurableObjectStorage) {
    this.sql.exec('CREATE TABLE IF NOT EXISTS entities(type TEXT NOT NULL,id TEXT NOT NULL,data TEXT,seq INTEGER NOT NULL,PRIMARY KEY(type,id)); CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,type TEXT NOT NULL,id TEXT NOT NULL,data TEXT); CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY);')
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS entities_seq ON entities(seq);
      CREATE INDEX IF NOT EXISTS assignment_course ON entities(json_extract(data,'$.course_id')) WHERE type='assignment' AND data IS NOT NULL;
      CREATE INDEX IF NOT EXISTS link_assignment ON entities(json_extract(data,'$.assignment_id')) WHERE type='link' AND data IS NOT NULL;
      CREATE INDEX IF NOT EXISTS link_file ON entities(json_extract(data,'$.file_id')) WHERE type='link' AND data IS NOT NULL;
      CREATE INDEX IF NOT EXISTS occurrence_assignment ON entities(json_extract(data,'$.assignment_id')) WHERE type='recurring_occurrence' AND data IS NOT NULL;
      CREATE INDEX IF NOT EXISTS occurrence_series_sequence ON entities(json_extract(data,'$.series_id'),json_extract(data,'$.sequence_no')) WHERE type='recurring_occurrence' AND data IS NOT NULL;
      CREATE INDEX IF NOT EXISTS file_course_path ON entities(json_extract(data,'$.course_path')) WHERE type='file' AND data IS NOT NULL;
    `)
  }
  get sql() { return this.storage.sql }
  private decode(row: Record<string, SqlStorageValue>): SyncEntity { return { entity_type: row.type as EntityType, entity_id: row.id as string, data: row.data === null ? null : JSON.parse(row.data as string), seq: row.seq as number } }
  read(type: EntityType,id: string) { const row = this.sql.exec('SELECT * FROM entities WHERE type=? AND id=?',type,id).toArray()[0]; return row ? this.decode(row) : undefined }
  private hasLive(type: EntityType, id: string) {
    for (const _ of this.sql.exec('SELECT 1 FROM entities WHERE type=? AND id=? AND data IS NOT NULL',type,id)) return true
    return false
  }
  hasOccurrenceForAssignment(id: string) {
    for (const _ of this.sql.exec("SELECT 1 FROM entities WHERE type='recurring_occurrence' AND data IS NOT NULL AND json_extract(data,'$.assignment_id')=? LIMIT 1",id)) return true
    return false
  }
  listLive(types: readonly EntityType[]): SyncEntity[] {
    if (!types.length) return []
    return this.sql.exec(`SELECT * FROM entities WHERE type IN (${types.map(() => '?').join(',')}) AND data IS NOT NULL ORDER BY seq`, ...types)
      .toArray().map(row => this.decode(row))
  }
  snapshotBody(pending_baselines: PendingBaselines): ReadableStream<Uint8Array> {
    const metadata = JSON.stringify({ cursor: this.cursor(), server_time: new Date().toISOString(), pending_baselines })
    // Capture a single revision synchronously. The stream never reopens a SQL
    // cursor after yielding, when concurrent writes could change its contents.
    const rows: (Record<string, SqlStorageValue> | undefined)[] = this.sql.exec('SELECT * FROM entities ORDER BY seq').toArray()
    let index = 0
    return new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(metadata.slice(0,-1) + ',"entities":[')) },
      pull(controller) {
        const chunk = []
        let length = 0
        while (index < rows.length && length < 64 * 1024) {
          const row = rows[index]!
          const entity = (index ? ',' : '') + wirePrefix(row.type,row.id,row.seq) + (row.data ?? 'null') + '}'
          rows[index++] = undefined
          chunk.push(entity)
          length += entity.length
        }
        if (index === rows.length) chunk.push(']}')
        controller.enqueue(encoder.encode(chunk.join('')))
        if (index === rows.length) controller.close()
      },
      cancel() { rows.length = 0 },
    })
  }
  cursor() { return this.sql.exec('SELECT COALESCE(MAX(seq),0) AS seq FROM changes').one().seq as number }
  syncPage(cursor: number, limit: number, latest: number, extra: { acknowledged: string[] } | { pending_baselines: PendingBaselines }): string {
    const metadata = JSON.stringify({ server_time: new Date().toISOString(), ...extra }).slice(1)
    const suffix = (next: number) => `],"cursor":${next},"has_more":${next < latest},${metadata}`
    const prefix = '{"changes":['
    const envelopeBytes = prefix.length + bytes(suffix(0)) - 1 + Number(0 < latest)
    const acknowledgmentBytes = 'acknowledged' in extra ? bytes(JSON.stringify(extra.acknowledged)) - 2 : 0
    const changes: string[] = []
    let changeBytes = 0
    let next = cursor
    const rows = cursor === latest ? [] : this.sql.exec(
      'SELECT *,length(CAST(data AS BLOB)) AS data_bytes FROM changes WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?', cursor, latest, limit)
    for (const row of rows) {
      const seq = row.seq as number
      const head = wirePrefix(row.type,row.id,seq)
      const rowBytes = bytes(head) + ((row.data_bytes as number | null) ?? 4) + 1
      const separator = Number(changes.length > 0)
      // `true` uses one byte less than `false`. Each additional row needs a comma.
      const candidateBytes = envelopeBytes + String(seq).length - Number(seq < latest) + changeBytes + rowBytes + separator
      if (candidateBytes > syncLimits.maxBodyBytes) {
        if (!changes.length && candidateBytes - acknowledgmentBytes > syncLimits.maxBodyBytes) throw responseTooLarge()
        // A push may return acknowledgments alone. The same cursor then resumes the pull.
        break
      }
      changeBytes += rowBytes + separator
      changes.push(head + (row.data ?? 'null') + '}')
      next = seq
    }
    if (prefix.length + bytes(suffix(next)) + changeBytes > syncLimits.maxBodyBytes) throw responseTooLarge()
    return prefix + changes.join(',') + suffix(next)
  }
  hasOperation(id:string){return this.sql.exec('SELECT id FROM operations WHERE id=?',id).toArray().length>0}
  commit(operationId: string, changes: SyncMutation[], position?: SyncPosition) {
    if (typeof operationId !== 'string' || operationId.length<1 || operationId.length>200 || !Array.isArray(changes) || changes.length>20000) throw new ApiError(400,'Invalid operation')
    return this.storage.transactionSync(()=>{
      if (this.hasOperation(operationId)) return false
      let changed = false
      for (const change of changes) changed = this.apply(change, position) || changed
      this.sql.exec('INSERT INTO operations(id) VALUES(?)',operationId)
      return changed
    })
  }
  private publish(type: EntityType,id: string,data: Record<string,unknown>|null) {
    // A mutation can be small while the merged entity exceeds a whole response page.
    const encoded=data===null?null:JSON.stringify(data)
    const seq = Number.MAX_SAFE_INTEGER
    const envelope = `{"cursor":${seq},"changes":[${wirePrefix(type,id,seq)}}],"acknowledged":[],"has_more":false,"server_time":"9999-01-01T00:00:00.000Z"}`
    const room = syncLimits.maxBodyBytes - bytes(envelope)
    // A UTF-16 code unit contributes at most three UTF-8 bytes. Most records
    // fit without allocating a byte buffer solely to count the encoded size.
    if (encoded !== null && encoded.length * 3 > room && bytes(encoded) > room) {
      throw new ApiError(413, 'Entity exceeds sync response limit')
    }
    const result=this.sql.exec('INSERT INTO changes(type,id,data) VALUES(?,?,?) RETURNING seq',type,id,encoded).one()
    this.sql.exec('INSERT INTO entities(type,id,data,seq) VALUES(?,?,?,?) ON CONFLICT(type,id) DO UPDATE SET data=excluded.data,seq=excluded.seq',type,id,encoded,result.seq)
  }
  private apply(change: SyncMutation, position?: SyncPosition) {
    if (!change || !entityTypes.includes(change.entity_type) || typeof change.entity_id!=='string' || !/^[\w.:@-]{1,200}$/.test(change.entity_id)) throw new ApiError(400,'Invalid entity')
    const {entity_type:type,entity_id:id,data}=change
    const previous=this.read(type,id)
    if (change.require_trashed !== undefined) {
      if (change.require_trashed !== true || type !== 'assignment' || data !== null) throw new ApiError(400,'Invalid permanent deletion')
      if (previous?.data === null) return false
      if (!previous?.data || previous.data.trashed_at == null) throw new ApiError(409,'Assignment is not in the trash')
    }
    if (data === null) {
      if (previous?.data === null) return false
      this.publish(type,id,null)
      this.cascade(type,id,new Set())
      return true
    }
    if (!data || Array.isArray(data) || typeof data!=='object' || Object.keys(data).some(key=>!fields[type].includes(key))) throw new ApiError(400,'Unsupported field')
    if (previous?.data === null) {
      // A common-file association has a deterministic ID. Only a complete insert
      // after observing the deletion (or deleting in this batch) may reuse it.
      const observed = position && (previous.seq <= position.cursor || previous.seq > position.beforeBatch)
      if (type !== 'common_file' || !observed || !fields.common_file.every(key => Object.hasOwn(data, key))) return false
    }
    const merged={...previous?.data,...data}
    const clearsDrivePath = type === 'file' && merged.drive_path != null
      && typeof data.course_path === 'string' && !Object.hasOwn(data, 'drive_path')
    if (clearsDrivePath) merged.drive_path = null
    if (type==='semester' && 'archived' in data && data.archived!==0 && data.archived!==1) throw new ApiError(400,'Invalid archive state')
    if (type==='setting' && !['theme','naming_template'].includes(id)) throw new ApiError(400,'Private setting')
    if (type==='ai_setting' && !['assignment_provider_id','material_provider_id','assignment_fallback_provider_ids'].includes(id)) throw new ApiError(400,'Private AI setting')
    if (type === 'ai_setting' && id === 'assignment_fallback_provider_ids') {
      let order: unknown
      try { order = typeof merged.value === 'string' && merged.value.length <= 1024 ? JSON.parse(merged.value) : null }
      catch { throw new ApiError(400, 'Invalid AI fallback order') }
      if (!Array.isArray(order) || order.length > 4 || new Set(order).size !== order.length ||
          order.some(value => typeof value !== 'string' || !/^[\w.:@-]{1,200}$/.test(value))) {
        throw new ApiError(400, 'Invalid AI fallback order')
      }
    }
    if ((type==='module_state' && !builtins.includes(id)) || (type==='module_file_link' && !builtins.includes(String(merged.module_id)))) throw new ApiError(400,'Unsupported module')
    if (oversizedSyncTextField(data)) throw new ApiError(400, 'Value too long')
    for (const [key,value] of Object.entries(data)) {
      if (key==='custom_fields') { if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length>40 || Object.entries(value).some(([k,v])=>!k.trim() || new TextEncoder().encode(k).length>80 || typeof v!=='string' || new TextEncoder().encode(v).length>4000)) throw new ApiError(400,'Invalid custom fields') }
      else if (value!==null && !['string','number','boolean'].includes(typeof value)) throw new ApiError(400,'Invalid value')
    }
    const required=(key:string)=>{if(typeof merged[key]!=='string'||!String(merged[key]).trim())throw new ApiError(400,'Required field is empty')}
    if(type==='semester'||type==='course')required('name')
    if(type==='assignment')required('title')
    if(type==='import_course_map'||type==='import_link'||type==='import_ignored'){
      const validKey=(value:unknown)=>typeof value==='string'&&value.length>0&&new TextEncoder().encode(value).length<=120&&!/[\u0000-\u001f\u007f-\u009f]/.test(value)
      const keys=['module_id','account_key','remote_course_id',...(type==='import_course_map'?[]:['remote_assignment_id'])]
      if(keys.some(key=>!validKey(merged[key])))throw new ApiError(400,'Invalid import identity')
      if(type!=='import_course_map'){
        let baseline:Record<string,unknown>
        try{baseline=JSON.parse(String(merged.baseline))}catch{throw new ApiError(400,'Invalid import baseline')}
        const allowed=['id','course_id','title','description','due_at','status','url']
        if(!baseline||typeof baseline!=='object'||Array.isArray(baseline)||Object.keys(baseline).some(key=>!allowed.includes(key))||baseline.id!==merged.remote_assignment_id||baseline.course_id!==merged.remote_course_id||typeof baseline.title!=='string'||!baseline.title.trim()||new TextEncoder().encode(baseline.title).length>500||typeof baseline.description!=='string'||new TextEncoder().encode(baseline.description).length>10000||!['unknown','submitted','graded'].includes(String(baseline.status))||typeof baseline.url!=='string'||new TextEncoder().encode(baseline.url).length>2048||(baseline.url!==''&&(!baseline.url.startsWith('https://')||baseline.url.includes('@'))))throw new ApiError(400,'Invalid import baseline')
        if(baseline.due_at!=null){const date=baseline.due_at;if(typeof date!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(date)||!Number.isFinite(new Date(date+'Z').getTime())||new Date(date+'Z').toISOString().slice(0,19)!==date)throw new ApiError(400,'Invalid import baseline')}
      }
      const predicate=keys.map(key=>`json_extract(data,'$.${key}')=?`).join(' AND ')
      if(this.sql.exec(`SELECT id FROM entities WHERE type=? AND id<>? AND data IS NOT NULL AND ${predicate} LIMIT 1`,type,id,...keys.map(key=>String(merged[key]))).toArray().length)throw new ApiError(400,'Duplicate import identity')
      if(type==='import_link'&&this.sql.exec("SELECT id FROM entities WHERE type='import_link' AND id<>? AND data IS NOT NULL AND json_extract(data,'$.module_id')=? AND json_extract(data,'$.assignment_id')=? LIMIT 1",id,String(merged.module_id),String(merged.assignment_id)).toArray().length)throw new ApiError(400,'Duplicate import assignment')
    }
    if(type==='link'&&!['prompt','reference','solution'].includes(String(merged.role)))throw new ApiError(400,'Invalid file role')
    if(type==='common_file'&&!['textbook','extra','other'].includes(String(merged.kind)))throw new ApiError(400,'Invalid common file kind')
    if(type==='setting'&&id==='theme'&&!['light','dark','system'].includes(String(merged.value)))throw new ApiError(400,'Invalid theme')
    if(type==='module_state'&&![true,false,0,1].includes(merged.enabled as boolean))throw new ApiError(400,'Invalid module state')
    if(type==='file'&&merged.size!=null&&(!Number.isSafeInteger(merged.size)||Number(merged.size)<0))throw new ApiError(400,'Invalid file size')
    for(const key of ['due_at','scheduled_at','end_at']){
      const value=merged[key];if(value==null||value==='')continue
      if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(value))throw new ApiError(400,'Invalid date')
      const date=new Date(`${value.length===16?value+':00':value}Z`);if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,value.length)!==value)throw new ApiError(400,'Invalid calendar date')
    }
    const nullable=['due_at','scheduled_at','end_at','max_occurrences','assignment_id','cloud_version','size','drive_id','drive_resource_key','course_path','drive_path','trashed_at']
    for(const [key,value]of Object.entries(merged))if(value===null&&!nullable.includes(key))throw new ApiError(400,'Invalid null field')
    for(const key of ['size','max_occurrences','sequence_no','overridden'])if(merged[key]!=null&&(!Number.isSafeInteger(merged[key])||Number(merged[key])<0))throw new ApiError(400,'Invalid number')
    if(merged.overridden!==undefined&&![0,1].includes(Number(merged.overridden)))throw new ApiError(400,'Invalid override state')
    if(type==='calendar'){const value=String(merged.week1_start_date??'');if(!/^\d{4}-\d\d-\d\d$/.test(value)||!Number.isFinite(new Date(value+'T00:00:00Z').getTime())||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value)throw new ApiError(400,'Invalid calendar date')}
    const numbers=['size','max_occurrences','sequence_no','overridden','drive_unavailable','archived']
    const booleans=['enabled']
    for(const [key,value]of Object.entries(merged))if(key!=='custom_fields'&&!numbers.includes(key)&&!booleans.includes(key)&&value!==null&&typeof value!=='string')throw new ApiError(400,'Invalid field type')
    if(type==='recurring_occurrence'&&this.sql.exec("SELECT id FROM entities WHERE type='recurring_occurrence' AND id<>? AND data IS NOT NULL AND ((json_extract(data,'$.series_id')=? AND json_extract(data,'$.sequence_no')=?) OR (? IS NOT NULL AND json_extract(data,'$.assignment_id')=?)) LIMIT 1",id,String(merged.series_id??''),Number(merged.sequence_no??0),typeof merged.assignment_id==='string'?merged.assignment_id:null,typeof merged.assignment_id==='string'?merged.assignment_id:null).toArray().length>0)throw new ApiError(400,'Duplicate recurrence occurrence')
    if(type==='recurring_occurrence' && (!Number.isSafeInteger(merged.sequence_no)||Number(merged.sequence_no)<1||!['planned','blocked','generated','skipped','cancelled'].includes(String(merged.state))))throw new ApiError(400,'Invalid occurrence')
    if(type==='file'){
      if(merged.drive_path!=null){
        const reference=merged.drive_path
        if(typeof reference!=='string'||reference.length>4096||/[\u0000-\u001f\u007f-\u009f]/.test(reference)||!reference.startsWith('drive://')||merged.course_path!=null||merged.drive_id)throw new ApiError(400,'Invalid Drive relative reference')
        const parts=reference.slice('drive://'.length).split('/')
        if(parts.some(part=>!part||part==='.'||part==='..'||part.includes('\\')))throw new ApiError(400,'Invalid Drive relative reference')
      }
      if(merged.course_path!=null){
        const reference=merged.course_path
        if(typeof reference!=='string'||reference.length>4096||/[\u0000-\u001f\u007f-\u009f]/.test(reference)||!reference.startsWith('course://'))throw new ApiError(400,'Invalid course reference')
        const [course,...parts]=reference.slice('course://'.length).split('/')
        if(!course||/[\\:]/.test(course)||!parts.length||parts.some(part=>!part||part==='.'||part==='..'||part.includes('\\'))||!this.hasLive('course',course)||merged.drive_id)throw new ApiError(400,'Invalid course reference')
      }
      const drive=merged.drive_id!=null||id.startsWith('gdrive-')
      if(drive){
        if(!validDriveId(merged.drive_id)||id!==`gdrive-${merged.drive_id}`||!validResourceKey(merged.drive_resource_key??undefined)||merged.cloud_version!==undefined||merged.size!=null||merged.drive_unavailable!==undefined&&![0,1].includes(merged.drive_unavailable as number))throw new ApiError(400,'Invalid Google Drive reference')
        if(previous?.data&&previous.data.drive_id!==merged.drive_id)throw new ApiError(400,'Google Drive identity is immutable')
      }else if(merged.drive_resource_key!=null||merged.drive_unavailable!==undefined&&merged.drive_unavailable!==0||previous?.data?.drive_id)throw new ApiError(400,'Invalid Google Drive reference')
    }
    if (type==='file' && (typeof merged.name!=='string' || !merged.name.trim() || (merged.drive_id?new TextEncoder().encode(merged.name).length>1024:merged.name.length>255) || /[\u0000-\u001f\u007f-\u009f]/.test(merged.name) || !merged.drive_id && /[\\/]/.test(merged.name))) throw new ApiError(400,'Invalid file name')
    if (type==='assignment' && !['todo','doing','done','submitted'].includes(String(merged.status??'todo'))) throw new ApiError(400,'Invalid assignment status')
    if (type === 'assignment' && merged.trashed_at != null) {
      const date = merged.trashed_at
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(date) ||
          !Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date) throw new ApiError(400,'Invalid trash timestamp')
    }
    if (type==='file' && ('cloud_version' in data) && (data.cloud_version!==null||previous?.data?.cloud_version)) throw new ApiError(400,'Cloud content is server managed')
    for (const [key,parentType] of parents[type]??[]) { const parentId=merged[key]; if (key==='assignment_id' && type==='recurring_occurrence' && !parentId) continue; if (typeof parentId!=='string' || !this.hasLive(parentType,parentId)) throw new ApiError(400,'Missing parent') }
    if (type==='calendar' && merged.semester_id!==id) throw new ApiError(400,'Invalid calendar ID')
    if (type==='common_file' && id!==`${merged.course_id}:${merged.file_id}`) throw new ApiError(400,'Invalid association ID')
    if (type==='module_file_link') { if (merged.owner_type!=='recurring_series' || !this.hasLive('recurring_series',String(merged.owner_id))) throw new ApiError(400,'Missing module owner') }
    if (previous?.data && !clearsDrivePath && Object.entries(data).every(([key,value]) => {
      const prior = previous.data![key]
      return prior === value || key === 'custom_fields' && JSON.stringify(prior) === JSON.stringify(value)
    })) return false
    this.publish(type,id,merged)
    return true
  }
  setFileVersion(id:string,version:string|null,mime?:string,size?:number) {
    return this.storage.transactionSync(()=>{ const row=this.read('file',id); if (!row?.data) throw new ApiError(404,'File not found'); if(row.data.drive_id||id.startsWith('gdrive-'))throw new ApiError(400,'Google Drive references have no content'); this.publish('file',id,{...row.data,cloud_version:version,...(mime?{mime,size}:{})}); return row.data.cloud_version })
  }
  private cascade(type:EntityType,id:string,deleted:Set<string>) {
    const selections = (cascadeEdges.get(type) ?? []).map(({type,field}) => ({
      clause: `SELECT * FROM entities WHERE type='${type}' AND data IS NOT NULL AND json_extract(data,'$.${field}')=?`,
      bindings: [id],
    }))
    if (type === 'course') selections.push({
      clause: "SELECT * FROM entities WHERE type='file' AND data IS NOT NULL AND json_extract(data,'$.course_path')>=? AND json_extract(data,'$.course_path')<?",
      bindings: [`course://${id}/`, `course://${id}0`],
    })
    if (!selections.length) return
    const affected = this.sql.exec(selections.map(query=>query.clause).join(' UNION ALL ')+' ORDER BY seq',
      ...selections.flatMap(query=>query.bindings)).toArray()
    for (const record of affected) {
      const row = this.decode(record)
      if (!row.data) continue
      if(type==='course'&&row.entity_type==='file'&&typeof row.data.course_path==='string'&&row.data.course_path.startsWith(`course://${id}/`))this.publish('file',row.entity_id,{...row.data,course_path:null})
      const dependent=(parents[row.entity_type]??[]).some(([key,parentType])=>parentType===type && row.data?.[key]===id)
      const moduleOwner=type==='recurring_series' && row.entity_type==='module_file_link' && row.data.owner_id===id
      if (dependent && type==='assignment' && row.entity_type==='recurring_occurrence') { this.publish('recurring_occurrence',row.entity_id,{...row.data,assignment_id:null,state:'skipped'});continue }
      if (dependent || moduleOwner) {
        const key = `${row.entity_type}:${row.entity_id}`
        if (deleted.has(key)) continue
        deleted.add(key)
        if(['link','common_file','module_file_link'].includes(row.entity_type)){const fileId=String(row.data.file_id??'');this.publish('history',crypto.randomUUID(),{file_id:fileId,link_id:row.entity_type==='link'?row.entity_id:'',assignment_id:String(row.data.assignment_id??''),assignment_title:'',event_type:row.entity_type==='common_file'?'common_removed':row.entity_type==='module_file_link'?'module_unlinked':'unlinked',file_name:String(this.read('file',fileId)?.data?.name??''),occurred_at:new Date().toISOString()})}
        this.publish(row.entity_type,row.entity_id,null); this.cascade(row.entity_type,row.entity_id,deleted) }
    }
  }
}
