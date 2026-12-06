import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const month=process.argv[2] ?? new Date(Date.now()+9*3600000).toISOString().slice(0,7)
if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw Error('年月はYYYY-MM形式で指定してください')
const repo='sarada7739/AsaSift'
const gh=(args)=>execFileSync('gh',args,{encoding:'utf8',maxBuffer:16*1024*1024})
const pages=JSON.parse(gh(['api','--paginate','--slurp','repos/'+repo+'/actions/artifacts?per_page=100']))
const reports=pages.flatMap(p=>p.artifacts).filter(a=>/^sol-usage-\d+-\d+$/.test(a.name) &&
  new Date(Date.parse(a.created_at)+9*3600000).toISOString().startsWith(month))
let usd=0, calls=0, unknown=0, missing=0
for(const report of reports){
  if(report.expired){missing++;continue}
  const dir=await mkdtemp(join(tmpdir(),'asasift-cost-'))
  try{
    gh(['run','download',String(report.workflow_run.id),'--repo',repo,'--name',report.name,'--dir',dir])
    const u=JSON.parse(await readFile(join(dir,'usage.json'),'utf8'))
    usd+=u.estimatedUsd;calls+=u.calls.length;unknown+=u.unconfirmed
  }catch{missing++}finally{await rm(dir,{recursive:true,force:true})}
}
console.log(month+'（日本時間） 保存済み費用記録 '+reports.length+'件／計測済みAPI呼び出し '+calls+'回')
console.log('確認できた使用量によるAPI料金の推定合計 US$'+usd.toFixed(6)+'／使用量未確定 '+unknown+'回／取得不能 '+missing+'件')
