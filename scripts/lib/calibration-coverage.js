'use strict';

// Sidecar only. Keep the original calibration fingerprint and raw predictions.
// Count distinct opponents separately from the number of repeated comparisons.
function coverage(result, refit, hash) {
    const rows = result.papers;
    const ids = rows.map(r=>r.paperId).sort();
    const links = new Map(ids.map(id=>[id,new Set()]));
    const swapped = new Map(ids.map(id=>[id,new Set()]));
    const flips = new Map(ids.map(id=>[id,0]));
    let paired = 0, reversed = 0;
    for (const c of result.comparisons) {
        const {paperA:a,paperB:b} = c;
        links.get(a).add(b); links.get(b).add(a);
        if (c.bidirectional && c.forward && c.reverse) {
            paired++;
            if (c.flipped) {
                reversed++;
                for (const id of [a,b]) flips.set(id,flips.get(id)+1);
            } else if (c.consistent === true) {
                swapped.get(a).add(b); swapped.get(b).add(a);
            }
        }
    }
    const component = new Map();
    for (const id of ids) {
        if (component.has(id)) continue;
        const todo=[id];
        while (todo.length) {
            const node=todo.pop();
            if (component.has(node)) continue;
            component.set(node,id);
            for (const next of links.get(node)) if (!component.has(next)) todo.push(next);
        }
    }
    const movement=new Map(ids.map(id=>[id,0]));
    const ranks=new Map(rows.map(r=>[r.paperId,r.calibratedRank]));
    if (refit) {
        // Intentionally opt-in: a full leave-one-out sweep runs N additional fits.
        for (let i=0;i<result.comparisons.length;i++) {
            const alternate=refit(result.comparisons.filter((_,index)=>index!==i));
            if (!alternate.solver.converged) throw new Error('删除单场后的拟合未收敛');
            for (const p of alternate.papers) {
                const delta=Math.abs(p.calibratedRank - ranks.get(p.paperId));
                movement.set(p.paperId,Math.max(delta,movement.get(p.paperId)));
            }
        }
    }
    const papers=rows.map(p=>{
        const id=p.paperId;
        const adequate=result.solver.converged && swapped.get(id).size>=2;
        return {paperId:id,opponents:links.get(id).size,component:component.get(id),flips:flips.get(id),
            consistentOpponents:swapped.get(id).size, capped:p.capped,
            maxRankChangeWithoutOneMatch:refit?movement.get(id):null,
            eligible:adequate, suggestedScore:adequate?p.calibratedScore:p.rawScore};
    });
    const body={calibrationSha256:result.calibrationSha256,prior:result.config.priorWeight,
        compared:ids.filter(id=>links.get(id).size).length,total:ids.length,
        components:new Set(component.values()).size,paired,reversed,flipRate:paired?reversed/paired:null,
        leftOutFits:refit?result.comparisons.length:0,papers};
    return {...body,sha256:hash(body)};
}

// Only hold out pairs whose papers never played each other in the fitted log.
function holdoutAgreement(result, preferences) {
    const byId = new Map(result.papers.map(p=>[p.paperId,p]));
    const key=(a,b)=>JSON.stringify([a,b].sort());
    const seen=new Set(result.comparisons.map(c=>key(c.paperA,c.paperB)));
    const outcomes=[];
    for (const {paperA:a,paperB:b,winner} of preferences) {
        if (!byId.has(a)||!byId.has(b)||a===b||seen.has(key(a,b))||!['A','B','tie'].includes(winner))
            throw new Error('留出集有重复、训练对或不明论文');
        seen.add(key(a,b));
        const match=field=>{
            const x=byId.get(a)[field], y=byId.get(b)[field];
            return Number((x===y?'tie':x>y?'A':'B')===winner);
        };
        outcomes.push([match('rawScore'),match('calibratedScore')]);
    }
    const successes=i=>outcomes.reduce((s,r)=>s+r[i],0);
    return {count:outcomes.length,rawMatches:successes(0),mappedMatches:successes(1),
        pairedDelta:outcomes.length ? require('./evaluation-statistics').pairedInterval(
            outcomes.map(([x,y])=>y-x),'heldout') : null};
}
module.exports={coverage,holdoutAgreement};
