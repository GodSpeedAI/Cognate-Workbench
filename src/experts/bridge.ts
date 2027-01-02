// Compatible completion bridge for Cognate: its run_completion condition is stored but
// not automatically resolved. Follow committed events, repair on boot, and resolve native waits.
// Cognate's own durable run outbox remains the executor. This is not a second work scheduler.
import { IDENTITY_THREAD } from "../auth/identity.ts";
import { progress } from "./arrangement.ts";
import { ServiceError, type RuntimeService } from "@godspeedai/cognate-runtime-api";
import { stopAssignmentRun } from "./stopRun.ts";
import { RLM_AGENT_ID } from "@godspeedai/cognate-runtime-api";
import { EXPERT_AGENT, EXPERTS_THREAD, isUnfinished, type Assignment, type ExpertState, type Handoff, type RlmChildOutcome } from "./types.ts";
import { stepsGiven, ExpertsService } from "./service.ts";

/** Whether a failure is about the Assignment's own record. A service that refused or did not answer (the authority among
 *  them) says nothing about it, and the next pass tries again. */
const aboutTheRecord=(error:unknown):boolean=>error instanceof ServiceError
  ? error.code==="invalid_argument" || error.code==="not_found"
  : !(error instanceof Error && error.message.startsWith("Experts are busy"));
/** The answers that mean "this start is not admitted", as opposed to a service that could not answer. */
const REFUSED_START:ReadonlySet<string>=new Set(["failed_precondition","permission_denied","invalid_argument","not_found"]);

export class ExpertCompletionBridge {
  readonly controller=new AbortController();
  #task:Promise<void>|undefined;
  /** Cancelled Assignment attempts whose open RLM children were already cancelled by this process. */
  readonly #rlmCancelled=new Set<string>();
  error:string|null=null;
  constructor(readonly experts:ExpertsService,readonly tenant:string){}
  async reconcile():Promise<void>{
    const service:RuntimeService=this.experts.service;
    const caller=this.experts.caller(this.tenant);
    let state=await this.experts.state(this.tenant);
    const startedThisPass=new Map<string,number>();
    for(const a of Object.values(state.assignments)){
      if(this.controller.signal.aborted)return;
      // One Assignment that cannot be advanced never stops the others, or the server's start.
      try{await this.advance(state,a,startedThisPass);}
      catch(error){
        const reason=error instanceof Error ? error.message:String(error);
        console.error("[experts] assignment could not be advanced",a.id,reason);
        if(!aboutTheRecord(error))continue;
        await this.failAssignment(a,reason).catch(failure=>console.error("[experts] the failure could not be recorded",a.id,failure instanceof Error ? failure.message:failure));
      }
    }
    state=await this.experts.state(this.tenant);
    const waits=await service.listContinuations(caller,{status:"OPEN"});
    await this.reconcileRlmChildren(waits);
    for(const wait of waits){
      if(wait.type!=="expert-assignment")continue;
      const condition=wait.condition as {assignmentId?:string};
      const a=state.assignments[condition.assignmentId ?? ""];
      if(!a || isUnfinished(a))continue;
      const parent=state.assignments[a.parentId ?? ""];
      if(!parent || parent.runId!==wait.runId || !isUnfinished(parent))continue;
      const result=a.handoff ?? {assignmentId:a.id,status:a.status,disposition:"failed",failures:["Assignment cancelled"],output:"Assignment cancelled"};
      await service.resolveContinuation(caller,{continuationId:wait.id,action:"resume",input:JSON.parse(JSON.stringify(result)),idempotencyKey:`expert-return:${a.id}:${a.attempt}`});
      await this.experts.mutate(this.tenant,`reconciled:${a.id}:${a.attempt}`,{parentId:parent.id},s=>{s.assignments[a.id]!.reconciled=true;return {ok:true};});
    }
  }
  private async advance(state:ExpertState,a:Assignment,startedThisPass:Map<string,number>):Promise<void>{
    const service:RuntimeService=this.experts.service;
    const caller=this.experts.caller(this.tenant);
      if(a.status==="cancelled"){
        if(a.runId){
          const run=await service.getRun(caller,{runId:a.runId});
          await this.cancelRlmChildren(a).catch(error=>console.error("[experts] cancelling RLM children failed",error instanceof Error ? error.message:error));
          await stopAssignmentRun(service,caller,a);
        }
        return;
      }
      if(a.status==="queued" && !a.runId){
        if(!await this.experts.standing(this.tenant))return;
        if(a.parentId){
          // Children are admitted while their parent waits; they never consume root batch slots.
          if(!isUnfinished(state.assignments[a.parentId]!))return;
        }else{
          // T2 batching policy: a Team's queued roots dispatch in batches of its authoritative
          // `admissionBatch` (solo conversations keep one-at-a-time); concurrency is separately
          // bounded by the Team's admission lanes at the eligibility lookup.
          const groupKey=a.teamId ? `team:${a.teamId}` : `conversation:${a.conversationId}`;
          const batch=a.teamId ? (state.teams[a.teamId]?.limits.admissionBatch ?? 1) : 1;
          const boundedBatch=Number.isSafeInteger(batch) && (batch as number)>=1 && (batch as number)<=8 ? batch as number : 1;
          const activeRoots=Object.values(state.assignments).filter(other=>other.id!==a.id && !other.parentId && other.runId && isUnfinished(other) && (a.teamId ? other.teamId===a.teamId : other.conversationId===a.conversationId)).length;
          const dispatchedThisPass=startedThisPass.get(groupKey) ?? 0;
          if(activeRoots+dispatchedThisPass>=boundedBatch)return;
        }
        const groupKey=a.teamId ? `team:${a.teamId}` : `conversation:${a.conversationId}`;
        // Capability-bundles tranche P (§1.1): expert runs execute under the responsible agent
        // principal — `wb-agent:<expertId>` — so enforcement attributes work to the agent, never
        // to the operator or the shared system caller. Narrowing is lineage-derived (the child's
        // own assignment bounds); the principal creates no new identity authority (§1.7).
        const runCaller={actor:{id:`wb-agent:${a.expertId}`,kind:"agent" as const},tenant:this.tenant};
        let run:Awaited<ReturnType<RuntimeService["startRun"]>>;
        try{run=await service.startRun(runCaller,{agent:EXPERT_AGENT,input:{assignmentId:a.id,attempt:a.attempt,workspaceId:a.workspaceId},idempotencyKey:`expert-run:${a.id}:${a.attempt}`,correlationId:`expert:${a.id}:${a.attempt}`,...(a.execution.caseContext ? {caseContext:a.execution.caseContext} : {}),...(a.execution.traceparent ? {traceparent:a.execution.traceparent} : {})});}
        catch(error){
          // A refused start is an answer about this Assignment alone. It fails with the reason and the pass goes on, so one
          // refusal never holds up the others. Anything else (a store or service that did not answer) is still thrown and retried.
          if(!REFUSED_START.has((error as {code?:string}).code ?? ""))throw error;
          await this.refuseStart(a,error instanceof Error ? error.message:String(error));
          return;
        }
        startedThisPass.set(groupKey,(startedThisPass.get(groupKey) ?? 0)+1);
        // Stopped or replaced while the run was starting: that run must not be left going.
        if(!await this.experts.bindRun(this.tenant,a.id,a.attempt,run.runId)){const now=(await this.experts.state(this.tenant)).assignments[a.id];await stopAssignmentRun(service,caller,{id:a.id,attempt:a.attempt,runId:run.runId,...(now?.withdrawnAttempt===undefined ? {} : {withdrawnAttempt:now.withdrawnAttempt})});return;}
        a.runId=run.runId;a.status="running";
      }
      if(!a.runId || !isUnfinished(a))return;
      const run=await service.getRun(caller,{runId:a.runId});
      if(run.status==="waiting" && a.status!=="waiting")await this.experts.mutate(this.tenant,`waiting:${a.id}:${a.attempt}:${run.waitingOn.join(",")}`,{runId:run.runId},s=>{if(s.assignments[a.id]!.attempt===a.attempt && isUnfinished(s.assignments[a.id]!))s.assignments[a.id]!.status="waiting";return {ok:true};});
      if(!["completed","failed","cancelled"].includes(run.status))return;
      const result=run.output as {output?:{text?:string};receipt?:string}|null;
      const observedFailures:string[]=[];
      const rlmChildren:RlmChildOutcome[]=[];
      let terminalEventId:string|null=null;
      for await(const event of service.events(caller,{runId:run.runId})){
        if(["run.completed","run.failed","run.cancelled"].includes(event.eventType))terminalEventId=event.eventId;
        // J-RLM-CHILD-RUN: the parent recorded each child's terminal outcome after its wait resolved.
        if(event.eventType==="rlm.child.completed"){
          const child=event.payload as unknown as RlmChildOutcome;
          if(!rlmChildren.some(known=>known.invocationId===child.invocationId))rlmChildren.push(child);
        }
        if(event.eventType==="tool.call.failed"){
          const failed=event.payload as {tool?:string;error?:string};observedFailures.push(`${failed.tool ?? "tool"}: ${failed.error ?? "failed"}`);
        }
      }
      const handoff:Handoff=a.handoff ?? {
        assignmentId:a.id,expertId:a.expertId,runId:run.runId,disposition:run.status==="completed" ? "result":"failed",
        output:result?.output?.text ?? run.error ?? `Run ${run.status}`,artifacts:result?.receipt ? [result.receipt]:[],
        evidence:[`run:${run.runId}`],uncertainties:[],failures:run.status==="completed" ? []:[run.error ?? run.status],followUp:[],
      };
      if(result?.receipt && !handoff.artifacts.includes(result.receipt))handoff.artifacts.push(result.receipt);
      await this.experts.mutate(this.tenant,`return:${a.id}:${a.attempt}`,{runId:run.runId,status:run.status},s=>{
        const current=s.assignments[a.id]!;if(current.status==="cancelled" || current.attempt!==a.attempt)return {ok:true};
        const kept=current.handoff ? null:current.unsaid;
        // A report that was sent back is still the report: what the run ended with instead is not.
        if(kept?.verdict)current.verdict=kept.verdict;
        current.unsaid=null;
        const finalHandoff=current.handoff ?? (kept ? {...kept.handoff,uncertainties:[...kept.handoff.uncertainties,kept.note]}:handoff);
        finalHandoff.observedFailures=observedFailures;
        if(rlmChildren.length){
          finalHandoff.rlmChildren=rlmChildren;
          for(const child of rlmChildren){
            const ref=`rlm-child:${child.runId}:${child.status}`;if(!finalHandoff.evidence.includes(ref))finalHandoff.evidence.push(ref);
            // An operator-reconciled or unestablished child outcome is an uncertainty, so it can never read as plain success.
            const note=child.status==="unknown" ? `Child run ${child.runId} outcome is unknown and unresolved`
              : child.reconciled ? `Child run ${child.runId} outcome (${child.status}) was recorded by an operator after the provider's own view was unknown`:undefined;
            if(note && !finalHandoff.uncertainties.includes(note))finalHandoff.uncertainties.push(note);
          }
        }
        if(result?.receipt && !finalHandoff.artifacts.includes(result.receipt))finalHandoff.artifacts.push(result.receipt);
        if(run.status!=="completed"){finalHandoff.disposition="failed";finalHandoff.failures.push(run.error ?? run.status);}
        if(current.arrangement && run.status==="completed"){
          // An objective whose arrangement was left unfinished is not done, whatever its last answer says.
          const now=progress(current.arrangement.plan,stepsGiven(s,current));
          if(now.standing!=="done")finalHandoff.uncertainties.push(`This Team's arrangement was not finished: ${now.stuck ?? `not done yet: ${now.open.map(o=>s.experts[o.expertId]?.name ?? o.expertId).join(", ")}`}`);
        }
        current.handoff=finalHandoff;current.status=run.status==="completed" ? "reconciliation-required":run.status==="cancelled" ? "cancelled":"failed";
        const c=s.conversations[current.conversationId]!;const id=`return:${a.id}:${a.attempt}`;
        s.messages[id]={id,conversationId:c.id,assignmentId:a.id,sender:{kind:"expert",id:a.expertId},recipientId:a.parentId ? s.assignments[a.parentId]!.expertId:"human",text:finalHandoff.output,correlationId:run.correlationId,causationId:terminalEventId,delivery:"delivered",replyTo:a.parentId};
        if(!c.messageIds.includes(id))c.messageIds.push(id);return {ok:true};
      });
  }
  /** Records an Assignment that cannot go on as failed, with the reason, and stops a run it may have. */
  private async failAssignment(a:Assignment,reason:string):Promise<void>{
    if(!isUnfinished(a))return;
    await stopAssignmentRun(this.experts.service,this.experts.caller(this.tenant),a).catch(error=>console.error("[experts] stopping its run failed",error instanceof Error ? error.message:error));
    await this.refuseStart(a,reason,`This step could not be continued: ${reason}`);
  }
  /** Returns an Assignment whose start was refused: failed, with the refusal as its handoff, and no run. */
  async refuseStart(a:Assignment,reason:string,said=`The start was refused: ${reason}`):Promise<void>{
    await this.experts.mutate(this.tenant,`refused:${a.id}:${a.attempt}`,{reason},s=>{
      const current=s.assignments[a.id]!;if(!isUnfinished(current) || current.runId && current.runId!==a.runId || current.attempt!==a.attempt)return {ok:true};
      const text=said;
      current.handoff={assignmentId:a.id,expertId:a.expertId,runId:current.runId ?? "",disposition:"failed",output:text,artifacts:[],evidence:[],uncertainties:[],failures:[reason],followUp:[]};
      current.status="failed";
      for(const m of Object.values(s.messages))if(m.assignmentId===a.id && m.delivery==="queued" && !m.targetAssignmentId)m.delivery=m.inboxStatus="cancelled";
      const c=s.conversations[current.conversationId];const id=`return:${a.id}:${a.attempt}`;
      if(!c)return {ok:true};
      s.messages[id]={id,conversationId:c.id,assignmentId:a.id,sender:{kind:"expert",id:a.expertId},recipientId:(a.parentId ? s.assignments[a.parentId]?.expertId:undefined) ?? "human",text,correlationId:`expert:${a.id}:${a.attempt}`,causationId:null,delivery:"delivered",replyTo:a.parentId};
      if(!c.messageIds.includes(id))c.messageIds.push(id);return {ok:true};
    });
  }
  /** J-RLM-CHILD-RUN: resolve a parent's `rlm-child` wait once the linked child run is terminal. The wait's own
   * condition is never trusted: the child must be an `agent.rlm` run correlated to exactly this parent. */
  async reconcileRlmChildren(waits:readonly {id:string;type:string;runId:string;condition:unknown}[]):Promise<void>{
    const service:RuntimeService=this.experts.service;
    const caller=this.experts.caller(this.tenant);
    for(const wait of waits){
      if(wait.type!=="rlm-child" || this.controller.signal.aborted)continue;
      // One bad wait (a missing child, a resolution conflict) never blocks the others or the Assignment returns.
      try{
        const condition=wait.condition as {invocationId?:string;childRunId?:string}|null;
        if(!condition?.childRunId || !condition.invocationId)continue;
        const child=await service.getRun(caller,{runId:condition.childRunId});
        if(child.agent!==RLM_AGENT_ID || child.correlationId!==`rlm:${wait.runId}:${condition.invocationId}`)continue;
        if(!["completed","failed","cancelled"].includes(child.status))continue;
        let outcome:Record<string,unknown>|undefined;
        for await(const event of service.events(caller,{runId:child.runId})){
          // Since Cognate 0.11.0 the RLM outcome is a run step (`run.step.completed`, metadata.stepId
          // `step:rlm.outcome`, payload.result.rlmOutcome). The pre-step `rlm.outcome` event is read too, so a
          // child admitted by an older history still resolves.
          const meta=(event.metadata ?? {}) as {stepId?:unknown};
          const fromStep=event.eventType==="run.step.completed" && meta.stepId==="step:rlm.outcome"
            ? ((event.payload as {result?:{rlmOutcome?:Record<string,unknown>}}).result?.rlmOutcome)
            : undefined;
          const fromEvent=event.eventType==="rlm.outcome" ? (event.payload as Record<string,unknown>) : undefined;
          if(fromStep!==undefined) outcome=fromStep;
          else if(fromEvent!==undefined) outcome=fromEvent;
        }
        const reported=child.status==="completed" ? (child.output as {status?:string}|null)?.status : child.status;
        // `completed` needs a recorded `rlm.outcome` (the provider's evidence). A completed run without one, or with an
        // unrecognized status, is ambiguous, never success.
        const known=["completed","failed","timedOut","cancelled"].includes(String(reported));
        const status=(child.status!=="completed" ? child.status : known && outcome!==undefined ? reported : "unknown") as RlmChildOutcome["status"];
        const result:Record<string,unknown>={invocationId:condition.invocationId,runId:child.runId,status,...(outcome?.reconciled===true?{reconciled:true}:{}),evidence:Array.isArray(outcome?.evidence)?outcome!.evidence:[],...(typeof outcome?.resultRef==="string"?{resultRef:outcome.resultRef}:{}),...(child.error?{error:child.error}:{})};
        await service.resolveContinuation(caller,{continuationId:wait.id,action:"resume",input:JSON.parse(JSON.stringify(result)),idempotencyKey:`rlm-child:${wait.id}`});
      }catch(error){
        console.error("[experts] rlm-child reconciliation failed for",wait.id,error instanceof Error ? error.message:error);
      }
    }
  }
  /** A cancelled Assignment cancels the open RLM children its run started, through `rlm.cancel`, and records each. */
  async cancelRlmChildren(a:Assignment):Promise<void>{
    const key=`${a.id}:${a.attempt}`;
    if(!a.runId || this.#rlmCancelled.has(key))return;
    const service:RuntimeService=this.experts.service;
    const caller=this.experts.caller(this.tenant);
    const children=new Map<string,string>();
    for await(const event of service.events(caller,{runId:a.runId})){
      if(event.eventType!=="rlm.child.started")continue;
      const started=event.payload as {invocationId?:string;childRunId?:string};
      if(started.invocationId && started.childRunId)children.set(started.invocationId,started.childRunId);
    }
    for(const [invocationId,childRunId] of children){
      const child=await service.getRun(caller,{runId:childRunId});
      if(["completed","failed"].includes(child.status))continue;
      // The parent's own stop, which goes first, may already have ended the child. It is still stopped through rlm.cancel
      // and recorded; only one that finished on its own has nothing to stop.
      await service.invoke(caller,{capability:"rlm.cancel",input:{invocationId,parentRunId:a.runId,reason:"Parent Assignment cancelled"},idempotencyKey:`rlm-parent-cancel:${invocationId}`});
      await this.experts.mutate(this.tenant,`rlm-cancel:${invocationId}`,{invocationId,childRunId},s=>{
        s.audit??=[];
        s.audit.push({id:`rlm-cancel:${invocationId}`,capability:"rlm.cancel",by:"system",actorKind:"system",runId:a.runId,causationId:null});
        return {ok:true};
      });
    }
    this.#rlmCancelled.add(key);
  }
  async start():Promise<void>{
    await this.reconcile();
    this.#task=(async()=>{
      // Replay from zero closes the scan/follow race. Operations deduplicate in the registry and SDK.
      for await(const event of this.experts.service.events(this.experts.caller(this.tenant),{follow:true,signal:this.controller.signal})){
        if(this.controller.signal.aborted)return;
        // Access that comes back lets waiting work go on, so that is a reason to look as well.
        if(event.eventType==="state.changed" && [EXPERTS_THREAD,IDENTITY_THREAD].includes(String(event.metadata?.threadId)) || ["run.started","run.completed","run.failed","run.cancelled","run.waiting"].includes(event.eventType))this.#wake();
      }
    })().catch(error=>{if(!this.controller.signal.aborted){this.error=String(error);console.error("[experts] completion stream failed",this.error);}});
  }
  #due=false;
  #working:Promise<void>|undefined;
  /** A reconciliation reads the state as it is, so one answers for every event that came before it began. An event that
   *  comes while one is running gets another after it. */
  #wake():void{
    this.#due=true;
    this.#working??=(async()=>{
      while(this.#due && !this.controller.signal.aborted){
        await Bun.sleep(0); // events already waiting are counted in, and timers and sockets get their turn
        this.#due=false;
        try{await this.reconcile();this.error=null;}catch(error){this.error=error instanceof Error ? error.message:"Expert completion bridge failed";console.error("[experts] completion reconciliation failed",this.error);}
      }
    })().finally(()=>{this.#working=undefined;if(this.#due && !this.controller.signal.aborted)this.#wake();});
  }
  async stop():Promise<void>{this.controller.abort();await this.#task;await this.#working;}
}
