import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose'
import { z } from 'zod'
import { jstDay, limitedText } from '../utils/core'

const repo='sarada7739/AsaSift'
const issuer='https://token.actions.githubusercontent.com'
const jwks=createRemoteJWKSet(new URL(issuer+'/.well-known/jwks'))
export const repairAudience='asasift-sol-repair'
export function trustedJob(p: JWTPayload, probe: boolean) {
  const ref='refs/heads/main'
  const workflow=repo+'/.github/workflows/repair.yml@'
  return p.repository_id==='1484961721' && p.repository_owner_id==='232072704' && p.ref===ref &&
    p.workflow_ref===repo+'/.github/workflows/external-watch.yml@'+ref &&
    (p.job_workflow_ref===workflow+ref || (typeof p.sha==='string' && /^[a-f0-9]{40}$/.test(p.sha) && p.job_workflow_ref===workflow+p.sha)) &&
    p.event_name===(probe?'workflow_dispatch':'schedule') && typeof p.run_id==='string' && /^\d+$/.test(p.run_id)
}
export async function routeRepair(request: Request, ns: DurableObjectNamespace, probe: boolean) {
  const token=request.headers.get('Authorization')?.match(/^Bearer ([\w.-]{1,20000})$/)?.[1]
  if (!token || request.method!=='POST') return new Response(null,{status:404})
  let claims
  try { ({payload:claims}=await jwtVerify(token,jwks,{issuer,audience:repairAudience,algorithms:['RS256'],requiredClaims:['exp','iat']})) }
  catch {return new Response(null,{status:403})}
  if (!trustedJob(claims,probe)) return new Response(null,{status:403})
  const target=ns.get(ns.idFromName('sol-repair-usage'))
  if (probe) return target.fetch('https://internal.invalid/repair-ready')
  const fp=request.headers.get('X-Repair-Fingerprint') ?? ''
  if (!/^[a-f0-9]{20}$/.test(fp)) return new Response(null,{status:400})
  let body
  try {body=await limitedText(request,100000)} catch {return new Response(null,{status:413})}
  return target.fetch('https://internal.invalid/repair-infer',{method:'POST',
    headers:{'X-Run':String(claims.run_id),'X-Fingerprint':fp},body})
}
const toolName=z.enum(['read_sources','propose_repair'])
const payload=z.strictObject({
  model:z.literal('gpt-6.2-sol'),instructions:z.string(),input:z.string(),store:z.literal(false),
  service_tier:z.literal('default'),prompt_cache_options:z.strictObject({ttl:z.literal('30m')}),
  reasoning:z.strictObject({effort:z.literal('medium')}),max_output_tokens:z.number().int().positive().max(5500),
  tools:z.array(z.strictObject({type:z.literal('function'),name:toolName,description:z.string(),parameters:z.record(z.string(),z.unknown()),strict:z.literal(true)})).length(1),
  tool_choice:z.strictObject({type:z.literal('function'),name:toolName}),parallel_tool_calls:z.literal(false),
})
export async function inferRepair(request: Request, key: string | undefined, storage:DurableObjectStorage) {
  if (!key) return new Response(null,{status:503})
  const run=request.headers.get('X-Run') ?? '', fp=request.headers.get('X-Fingerprint') ?? ''
  if (!/^\d+$/.test(run)||!/^[a-f0-9]{20}$/.test(fp)) return new Response(null,{status:400})
  const parsed=payload.safeParse(await request.json().catch(()=>null))
  if (!parsed.success) return new Response(null,{status:400})
  const data=parsed.data, phase=data.tool_choice.name
  if (data.tools[0].name!==phase || (phase==='read_sources' && data.max_output_tokens>1200)) return new Response(null,{status:400})
  // モデルに接続する前に予約する。応答喪失や同じ日の再実行で二重課金しない。
  const allowed=await storage.transaction(async tx=>{
    const day=jstDay(Date.now())
    const record=await tx.get<{day:string; runs:Record<string,{fp:string;phase:string}>}>('reservations')
    const runs=record?.day===day?record.runs:{}
    if (phase==='read_sources' ? run in runs || Object.values(runs).some(r=>r.fp===fp) :
      runs[run]?.fp!==fp || runs[run]?.phase!=='read_sources') return false
    runs[run]={fp,phase}
    await tx.put('reservations',{day,runs})
    return true
  })
  if (!allowed) return new Response(null,{status:409})
  const result=await fetch('https://api.openai.com/v1/responses',{method:'POST',redirect:'manual',signal:AbortSignal.timeout(120000),
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(data)})
  if (!result.ok) {await result.body?.cancel();return new Response(null,{status:result.status>=400?result.status:502})}
  return new Response(result.body,{headers:{'Content-Type':'application/json','Cache-Control':'no-store'}})
}
