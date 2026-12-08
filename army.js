'use strict';

const Army = (() => {
  const key = name => {
    const value = String(name ?? '').normalize('NFC').replace(/\s+/g, '').toLowerCase();
    return ({의심소일:'의심소열', 삼별삼일:'사별삼일'})[value] ?? value;
  };
  const troops = ['기병','방패병','궁병','창병','병기'];
  const empty = index => ({index, troop:'창병', locked:false, members:[]});
  function read(value) {
    return [0,1,2].map(index => {
      const team = Array.isArray(value) ? value.find(item => item?.index === index) : null;
      if (!Array.isArray(team?.members)) return empty(index);
      return {...empty(index), troop:team.troop, locked:team.locked === true, members:team.members.slice(0,3)
        .filter(m => typeof m?.name === 'string' && m.name)
        .map(m => ({name:m.name, slots:[0,1].map(i => ({
          name:typeof m.slots?.[i]?.name === 'string' ? m.slots[i].name : '',
          level:m.slots?.[i]?.level ?? ''
        }))}))};
    });
  }

  function readEvidence(data,tacticIds) {
    const records=new Map();
    if (data?.schema_version!==1 || data.season!=='55-s1' || !Array.isArray(data.records)) {
      return {records,rules:[]};
    }
    for (const record of data.records) {
      if (record && tacticIds.has(record.id) && Number.isInteger(record.source?.photo) &&
          /^[a-f0-9]{64}$/.test(record.source?.sha256)) records.set(record.id,record);
    }
    const rules=(Array.isArray(data.rules)?data.rules:[]).filter(r=>
      r&&typeof r.id==='string'&&typeof r.reason==='string'&&
      ['team','same-holder','commander-holder'].includes(r.scope)&&records.has(r.producer)&&records.has(r.consumer))
      .map(r=>({...r,sources:[records.get(r.producer).source,records.get(r.consumer).source]}));
    return {records,rules};
  }

  function context(catalog, ownedGenerals, ownedTactics, cap, training, personalTactics = {}) {
    const status = catalog?.server_availability?.states_by_name ?? {};
    const generals = new Map(catalog?.generals.map(g => [key(g.name),g]));
    const tactics = new Map(catalog?.inherit_tactics.map(t => [key(t.name),t]));
    const uniques = new Map(catalog?.unique_tactics.map(t => [t.id,t]));
    const evidence=readEvidence(catalog?.synergy_evidence,
      new Set([...uniques.keys(),...[...tactics.values()].map(t=>t.id)]));
    return {
      generals,tactics,uniques,status,cap,training:readTraining(training),
      evidenceRules:evidence.rules,observations:evidence.records,
      formationEvidence:(catalog?.formation_evidence??[]).filter(rule=>
        rule?.source && typeof rule.effect==='string' && Number.isFinite(rule.points) && rule.points>0 &&
        (rule.kind==='faction'&&typeof rule.faction==='string' ||
         rule.kind==='troop'&&troops.includes(rule.troop) ||
         rule.kind==='bond'&&rule.members?.length===3&&new Set(rule.members.map(key)).size===3)),
      ownedG:new Set(ownedGenerals.map(key)),ownedT:new Set(ownedTactics.map(key).filter(id=>personalTactics[id]?.count!==0&&personalTactics[id]?.learned!==false)),personalTactics
    };
  }

  function assets(teams) {
    const g = new Set(), t = new Set();
    for (const team of teams) for (const member of team.members) {
      if (member.name) g.add(key(member.name));
      for (const slot of member.slots) if (slot.name) t.add(key(slot.name));
    }
    return {g,t};
  }

  function troopStatus(t, troop) {
    if (!troops.includes(troop) || !Array.isArray(t?.troop_restrictions) ||
        t.troop_restrictions.some(value=>!troops.includes(value))) return 'unknown';
    return !t.troop_restrictions.length || t.troop_restrictions.includes(troop)
      ? 'allowed' : 'blocked';
  }

  function allowedTactic(t, troop) {
    return Boolean(t?.s1_available!==false && t?.equip_limit!==0 && t?.type && t.type !== '내정' && troopStatus(t,troop)==='allowed');
  }

  function compatibleOptions(options, troop, ctx) {
    return (Array.isArray(options) ? options : [])
      .filter(name => allowedTactic(ctx.tactics.get(key(name)),troop));
  }

  // This check is independent of all search scores and pruning.
  function validate(teams, ctx, protectedTeams = [], complete = true) {
    const errors = [], generals = new Set(), tactics = new Map(), indices = new Set();
    for (const original of protectedTeams) {
      const entry = teams.find(team => team.index === original.index);
      if (JSON.stringify(entry) !== JSON.stringify(original)) errors.push('보호된 부대가 변경되었습니다.');
    }
    for (const team of teams) {
      const label = team.index + 1 + '군';
      if (indices.has(team.index)) errors.push(label + ' 번호 중복');
      indices.add(team.index);
      if (!team.members.length && !team.locked) continue;
      if (!troops.includes(team.troop)) errors.push(label + ' 병종을 선택하세요.');
      if (team.members.length !== 3) errors.push(label + ' 장수 3명이 필요합니다.');
      let cost = 0;
      for (const member of team.members) {
        const id = key(member.name), g = ctx.generals.get(id);
        if (!g || g.research_only || g.s1_available===false || ctx.status[g.name] === 'unavailable' || !ctx.ownedG.has(id)) {
          errors.push(label + ' 실전 사용 불가 장수 ' + member.name);
        }
        if (g && !ctx.uniques.has(g.unique_tactic_id)) errors.push('고유 전법 ID 미확인 ' + member.name);
        if (generals.has(id)) errors.push('장수 중복 ' + member.name);
        generals.add(id);
        if (!Number.isFinite(g?.cost)) errors.push('코스트 미확인 ' + member.name);
        else cost += g.cost;
        if (!/^[SABC]$/.test(g?.aptitude?.[team.troop] ?? '')) errors.push('병종 적성 미확인 ' + member.name);
        if (member.slots.length !== 2) errors.push(label + ' 전법 슬롯 수 오류');
        if (member.slots[1]?.name&&g&&ctx.training[g.id]?.awakened!==true) {
          const saved=ctx.existingTeams?.find(t=>t.index===team.index)?.members[team.members.indexOf(member)];
          const unchanged=!complete&&saved?.name===member.name&&
            JSON.stringify(saved.slots[1])===JSON.stringify(member.slots[1]);
          if(!unchanged)errors.push('2번 슬롯 각성 필요 '+member.name);
        }
        const memberTactics = new Set();
        for (const slot of member.slots) {
          const tk = key(slot.name);
          if (slot.level !== '' && (!Number.isInteger(Number(slot.level)) || Number(slot.level)<1 || Number(slot.level)>10)) errors.push('전법 레벨은 1~10 사이입니다.');
          if (!tk && !complete && !team.locked) continue;
          if (!tk || !ctx.ownedT.has(tk)) errors.push(label + ' 미보유 또는 빈 전법 ' + (slot.name || '슬롯'));
          if (!allowedTactic(ctx.tactics.get(tk),team.troop)) errors.push('전투 전법·병종 적용 미확인 또는 위반 ' + (slot.name || '슬롯'));
          if (tk) {
            const assigned = (tactics.get(tk) ?? 0) + 1;
            if (memberTactics.has(tk) || assigned > (ctx.tacticCopies?.get(tk) ?? 1)) errors.push('전법 중복 ' + slot.name);
            tactics.set(tk,assigned);
            memberTactics.add(tk);
          }
        }
      }
      if (cost > ctx.cap) errors.push(label + ' 코스트 ' + cost + '/' + ctx.cap + ' 초과');
    }
    return errors;
  }

  const groups = [
    ['weapon', /무기|무력|연격|반격|회심|범위 공격/],
    ['strategy', /책략|지력|연소|심리전|중독/],
    ['heal', /치료|회복/],
    ['control', /허망|공포|혼란|도발|무장 해제|허약/],
    ['support', /감소|선공|방어|증가|심리전/]
  ];
  function profile(t) {
    const description = [t?.summary,t?.target,JSON.stringify(t?.buffs),JSON.stringify(t?.debuffs)].join(' ');
    return groups.filter(([kind,pattern]) => pattern.test(description) || kind === 'heal' && t?.healing_rates).map(([kind]) => kind);
  }
  function power(t,g,ctx) {
    const kinds = profile(t), roles = g?.analysis?.roles ?? [];
    const roleFit = Number(kinds.includes('weapon') && roles.includes('무력형')) +
      Number(kinds.includes('strategy') && roles.includes('지력형')) +
      Number(kinds.includes('heal') && roles.includes('힐러형')) +
      Number(kinds.includes('control') && roles.includes('제어형')) +
      Number(kinds.includes('support') && roles.some(role => ['탱커형','지원형'].includes(role)));
    const name = kinds.includes('weapon') ? '무력' : kinds.includes('strategy') || kinds.includes('heal') ? '지력' : null;
    const observed = name ? g?.stat_snapshot?.values?.[name] : null;
    const value = name ? g?.stats?.[name] ?? observed : null;
    const level = ctx?.training[g?.id]?.level;
    const referenceLevel = Number.isFinite(g?.stats?.[name]) ? 1 : g?.stat_snapshot?.level;
    const growth = g?.growth?.[name];
    const stat = Number.isFinite(value) && Number.isFinite(level) && Number.isFinite(referenceLevel) &&
      Number.isFinite(growth) && level>=referenceLevel ? value+(level-referenceLevel)*growth : value;
    const active = t.type==='액티브' || t.type==='돌격';
    const rawRate = Number.isFinite(t.activation_pct) ? t.activation_pct/100 : .5;
    const rate = Math.min(1,Math.max(0,rawRate));
    const statFit = Number.isFinite(stat) ? Math.min(2,Math.max(0,stat/60)) : 1;
    return (t.rank==='S' ? 2 : t.rank==='A' ? 1.5 : 1) +
      Math.min(1,roleFit)*2 + statFit + (active ? rate*3 : 1.5) -
      (t.prep_turns===1 ? .75 : 0);
  }
  const functionsOf = t => t?.mechanics?.tags ?? [];
  function mainFunctions(t) {
    const f=functionsOf(t);
    return f.filter(x=>['weapon','strategy','heal','control','reduce','support','combo','normal','activation','stats','debuff'].includes(x));
  }
  function suitable(t,g,ctx,target,explicit=false) {
    const tags=functionsOf(t), own=functionsOf(ctx.uniques.get(g?.unique_tactic_id));
    const roles=g?.analysis?.roles ?? [];
    const intent=mainFunctions(target);
    if (roles.includes('지력형')&&!roles.includes('무력형')&&tags.includes('weapon')&&!tags.includes('strategy')) return false;
    if (tags.length===0) return explicit;
    if (intent.includes('weapon')&&!intent.includes('strategy')) return tags.includes('weapon') ||
      own.includes('combo')&&t.type==='돌격'&&tags.includes('debuff');
    if (intent.includes('strategy')&&!intent.includes('weapon')) return tags.includes('strategy') ||
      tags.includes('control') && !tags.includes('weapon');
    if (intent.length) return tags.some(x=>intent.includes(x));
    if (own.includes('combo')) return t.type==='돌격'||tags.includes('weapon')||tags.includes('normal');
    if (own.includes('crit')||roles.includes('무력형')) return tags.some(x=>['weapon','normal','combo','crit'].includes(x));
    if (roles.includes('지력형')) return tags.some(x=>['strategy','burn','control','activation'].includes(x));
    if (own.includes('reduce')||roles.some(r=>['힐러형','지원형','탱커형'].includes(r))) return tags.some(x=>['heal','reduce','support','stats','control'].includes(x));
    return tags.some(x=>['strategy','weapon','heal','control','reduce','support'].includes(x));
  }
  function synergy(t,g,ctx) {
    const tags=functionsOf(t), own=functionsOf(ctx.uniques.get(g?.unique_tactic_id));
    // Use the strongest local fit once. Team condition rules are assessed separately.
    return Math.max(
      own.includes('crit')&&tags.includes('weapon') ? 5 : 0,
      own.includes('combo')&&t.type==='돌격' ? 6 : 0,
      own.includes('weapon_team_trigger')&&tags.includes('weapon') ? 4 : 0,
      own.includes('strategy')&&tags.includes('strategy') ? 3 : 0,
      own.includes('insight')&&tags.includes('weapon') ? 2 : 0
    );
  }
  function uniqueActiveSupport(generals,ctx,tacticLevel=10) {
    const end=tacticLevel===1?0:1;
    return generals.flatMap((caster,index)=>{
      const support=ctx.uniques.get(caster?.unique_tactic_id)?.mechanics?.unique_active_support;
      if(!support)return [];
      const odd=support.odd_proc_pct[end], even=support.even_proc_pct[end];
      const skip=(index===0?support.leader_skip_pct:support.skip_pct)[end];
      const allies=generals.flatMap((ally,allyIndex)=>{
        const innate=ctx.uniques.get(ally?.unique_tactic_id);
        if(allyIndex===index||innate?.type!=='액티브')return [];
        return [{name:ally.name,tactic:innate.name,prep:innate.prep_turns===1,
          rate:innate.activation_pct??null}];
      });
      // Single ally; the proxy is bounded by the best applicable effect, not the sum of both allies.
      const fit=allies.reduce((best,ally)=>Math.max(best,(ally.rate??0)/100*.75+Number(ally.prep)*skip/100*.55),0);
      return [{caster:caster.name,leader:index===0,odd,even,skip,allies,
        score:((odd+even)/200)*fit+(index===0?support.leader_healing_pct[end]/100*.23:0)}];
    });
  }

  function verifiedInteractions(team,ctx) {
    const rules=ctx.evidenceRules;
    if (!rules?.length) return [];
    const holders=new Map();
    for (const member of team.members) {
      const general=ctx.generals.get(key(member.name));
      const ids=[general?.unique_tactic_id,...member.slots.map(slot=>ctx.tactics.get(key(slot.name))?.id)];
      for (const id of ids.filter(Boolean)) {
        if (!holders.has(id)) holders.set(id,new Set());
        holders.get(id).add(member.name);
      }
    }
    const emitted=new Set();
    return rules.filter(rule=>{
      const producer=holders.get(rule.producer), consumer=holders.get(rule.consumer);
      if (!producer || !consumer || emitted.has(rule.id)) return false;
      if (rule.scope==='same-holder' && ![...producer].some(name=>consumer.has(name))) return false;
      if (rule.scope==='commander-holder') {
        const commander=team.members[0]?.name;
        if (!producer.has(commander)||!consumer.has(commander)||rule.troop!==team.troop) return false;
      }
      emitted.add(rule.id);
      return true;
    });
  }

  function interactionDetails(rules) {
    const details=new Map();
    for (const rule of rules) {
      const id=JSON.stringify([rule.bonus_group??rule.id,rule.scope,rule.troop,rule.reason]);
      if (!details.has(id)) details.set(id,{reason:rule.reason,bonus_group:rule.bonus_group,sources:[]});
      const sources=details.get(id).sources;
      for (const source of rule.sources) {
        if (!sources.some(item=>item.batch===source.batch&&item.photo===source.photo&&item.sha256===source.sha256)) {
          sources.push(source);
        }
      }
    }
    return [...details.values()];
  }

  function currentProjection(team,ctx,others) {
    const occupied=assets(others).t, pending=[];
    const draft={...team,members:team.members.map(member=>{
      const g=ctx.generals.get(key(member.name));
      const awakened=ctx.training[g?.id]?.awakened;
      return {...member,slots:member.slots.map((slot,index)=>{
        if (!slot.name) return slot;
        const id=key(slot.name);
        const reason=index===1&&awakened!==true
          ? (awakened===false?'각성 완료 필요':'각성 상태 미확인')
          : !ctx.ownedT.has(id)?'현재 사용 가능한 전법 확인 필요'
          : occupied.has(id)?'다른 부대에서 사용 중'
          : !allowedTactic(ctx.tactics.get(id),team.troop)?'병종 또는 장착 조건 제한':'';
        if (!reason) return slot;
        pending.push({general:member.name,tactic:slot.name,reason});
        return {name:'',level:''};
      })};
    })};
    const errors=validate([...others,draft],ctx,others.filter(t=>t.locked),false);
    return {draft,pending,errors,filled:draft.members.flatMap(m=>m.slots).filter(s=>s.name).length};
  }

  function formationEffects(team,ctx) {
    const names=team.members.map(member=>key(member.name));
    const factions=names.map(name=>ctx.generals.get(name)?.faction);
    return (ctx.formationEvidence??[]).filter(rule=>
      (!rule.troop||rule.troop===team.troop) && (
        rule.kind==='troop' || rule.kind==='faction'&&factions.every(f=>f===rule.faction) ||
        rule.kind==='bond'&&rule.members.every(name=>names.includes(key(name)))));
  }

  function synergyReport(team,ctx){
    const generals=team.members.map(m=>ctx.generals.get(key(m.name)));
    const records=team.members.flatMap(m=>m.slots.map(s=>ctx.tactics.get(key(s.name))).filter(Boolean));
    const innate=generals.flatMap(g=>functionsOf(ctx.uniques.get(g?.unique_tactic_id)));
    const tags=records.flatMap(functionsOf);
    const merged=[...innate,...tags];
    const factions=generals.filter(g=>g?.faction).map(g=>g.faction);
    const uniqueSupport=uniqueActiveSupport(generals,ctx);
    const supportFit=Math.min(1,uniqueSupport.reduce((sum,a)=>sum+a.score,0));
    const offense=merged.some(x=>x==='weapon'||x==='strategy');
    const protection=merged.some(x=>x==='heal'||x==='reduce');
    const control=merged.includes('control');
    const style=protection?'유지형':control?'제어형':'공격형';
    const factors={
      innate:supportFit,
      equipped:0,
      roles:(Number(offense)+Number(protection)+Number(control))/3,
      formation:generals.reduce((n,g)=>n+Math.max(0,'CBAS'.indexOf(g?.aptitude?.[team.troop]??'?')),0)/12+
        Number(new Set(factions).size===1&&factions.length===3)*.25,
      reliability:0,
      resistance:Number(merged.includes('insight')),
      investment:generals.reduce((n,g)=>n+((ctx.training[g?.id]?.level??0)/50+Number(ctx.training[g?.id]?.awakened===true))/6,0)
    };
    const weights={innate:8,equipped:0,roles:9,formation:8,reliability:0,resistance:3,investment:5,...ctx.weights};
    const verified=verifiedInteractions(team,ctx);
    const evidenceBonus=Math.min(6,new Set(verified.map(rule=>rule.bonus_group??rule.id)).size*2);
    const points=Object.fromEntries(Object.entries(factors).map(([k,v])=>[k,Math.max(0,v)*weights[k]]));
    const verifiedFormation=formationEffects(team,ctx);
    return {style,factors,points,uniqueSupport,verified,evidenceBonus,verifiedFormation,
      score:Object.values(points).reduce((a,b)=>a+b,0)+evidenceBonus+
        verifiedFormation.reduce((sum,rule)=>sum+rule.points,0),
      evidence:'행동 순서, 같은 대상의 상태 유지와 실제 발동 결과는 전투에서 확인해야 합니다.'};
  }

  function tacticsFor(options, troop, general, ctx, unavailable, researchMode = false, rankLimit = null) {
    const priorities = compatibleOptions(options,troop,ctx).map(key);
    const target = priorities.length ? ctx.tactics.get(priorities[0]) : null;
    return [...ctx.tactics].flatMap(([id,t]) => {
      if (!ctx.ownedT.has(id) || unavailable.has(id) || !allowedTactic(t,troop) || rankLimit && t.rank!==rankLimit) return [];
      const pick = priorities.indexOf(id);
      if (!suitable(t,general,ctx,target,pick>=0)) return [];
      if (!target && !researchMode && pick<0) return [];
      const fit=synergy(t,general,ctx);
      const retained=target ? mainFunctions(t).filter(kind=>mainFunctions(target).includes(kind)) : [];
      const loss=target ? mainFunctions(target).filter(kind=>!retained.includes(kind)) : [];
      return [{name:t.name, score:power(t,general,ctx)+fit+(pick>=0?Math.max(1,5-pick):0)+retained.length*2,
        pick,reason:fit?'고유 전법 연계':'슬롯 기능 및 역할 적합',loss}];
    }).sort((a,b) => b.score-a.score || a.name.localeCompare(b.name,'ko'));
  }

  function replacements(name, troop, teammates, ctx, unavailable, unavailableTactics = new Set()) {
    const goal = ctx.generals.get(key(name));
    if (!goal) return [];
    const roles = goal.analysis?.roles ?? [], effects = profile(ctx.uniques.get(goal.unique_tactic_id));
    return [...ctx.generals].flatMap(([id,g]) => {
      const aptitude = 'CBAS'.indexOf(g.aptitude?.[troop] ?? '?');
      if (id===key(name) || unavailable.has(id) || !ctx.ownedG.has(id) ||
          ctx.status[g.name]==='unavailable' || !Number.isFinite(g.cost) || aptitude<1) return [];
      const roleFit = roles.filter(role => g.analysis?.roles?.includes(role)).length;
      const effectFit = profile(ctx.uniques.get(g.unique_tactic_id)).filter(kind => effects.includes(kind)).length;
      if (!roleFit && !effectFit) return [];
      const factionFit = teammates.filter(m => ctx.generals.get(key(m))?.faction===g.faction).length;
      const usedCost = teammates.reduce((sum,m) => sum+(ctx.generals.get(key(m))?.cost ?? 0),0);
      if (usedCost+g.cost>ctx.cap) return [];
      let tacticsFit = 0;
      for (const [tid,t] of ctx.tactics) {
        if (ctx.ownedT.has(tid) && !unavailableTactics.has(tid) && allowedTactic(t,troop) && suitable(t,g,ctx,null)) tacticsFit = Math.max(tacticsFit,power(t,g,ctx));
      }
      return [{name:g.name, score:aptitude*3+roleFit*4+effectFit*3+factionFit*2-g.cost*.35+tacticsFit*.28+(ctx.training[g.id]?.level??0)*.15+(ctx.training[g.id]?.promoted??0)*.6+Number(ctx.training[g.id]?.awakened===true)*3}];
    }).sort((a,b)=>b.score-a.score || a.name.localeCompare(b.name,'ko')).slice(0,3);
  }

  function readTraining(value) {
    const safe = Object.create(null);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return safe;
    for (const [id, row] of Object.entries(value)) {
      if (!row || typeof row !== 'object') continue;
      const bounded = (n,min,max) => Number.isInteger(n) && n>=min && n<=max ? n : null;
      safe[id] = {level:bounded(row.level,1,50), promoted:bounded(row.promoted,0,5),
        awakened:typeof row.awakened==='boolean' ? row.awakened : null};
    }
    return safe;
  }

  function research(ctx, used, {focus=[], troop='전체', faction='전체', limit=80, hanTrial=false}={}) {
    const focusKeys = [...new Set(focus.map(key).filter(Boolean))];
    const entries = [], excluded = [];
    for (const id of ctx.ownedG) {
      const g = ctx.generals.get(id);
      const name = g?.name ?? id;
      const reasons = [];
      if (used.g.has(id)) reasons.push('다른 저장 부대에 배정됨');
      if (!g) reasons.push('기준 DB에 장수 기록 없음');
      if (g && (ctx.status[g.name]==='unavailable'||g.s1_available===false)) reasons.push('서버 미등장');
      if (g && !Number.isFinite(g.cost)) reasons.push('코스트 미확인');
      if (g?.research_only) reasons.push('원본 검증 대기');
      if (reasons.length) excluded.push({name,reasons});
      if (g && !used.g.has(id) && ctx.status[g.name]!=='unavailable' && g.s1_available!==false) {
        const roles = g.analysis?.roles ?? [];
        const effects = profile(ctx.uniques.get(g.unique_tactic_id));
        const training = ctx.training[g.id] ?? {};
        // Relative investment preference from user-entered progress.
        const ready = (training.level ?? 0)*.16 + (training.promoted ?? 0)*.6 + (training.awakened===true ? 3 : 0);
        const attack = roles.some(r=>['무력형','지력형'].includes(r)) || effects.some(r=>['weapon','strategy'].includes(r));
        const sustain = roles.some(r=>['힐러형','지원형','탱커형'].includes(r)) || effects.some(r=>['heal','support'].includes(r));
        const control = roles.includes('제어형') || effects.includes('control');
        entries.push({id,g,roles,effects,training,ready,attack,sustain,control});
      }
    }
    const results=[], hypotheses=[], counts={evaluated:0,valid:0,overCost:0,unknown:0,lowAptitude:0};
    const push = (bucket,candidate,max) => {
      if (bucket.length>=max && candidate.score<=bucket[bucket.length-1].score) return;
      let left=0,right=bucket.length;
      while(left<right) {
        const mid=(left+right)>>>1;
        if(bucket[mid].score>=candidate.score) left=mid+1;
        else right=mid;
      }
      bucket.splice(left,0,candidate);
      if(bucket.length>max) bucket.pop();
    };
    const factionPool=faction==='전체'?entries:entries.filter(entry=>!entry.g.faction||entry.g.faction===faction);
    const types=troops.filter(t=>(ctx.potential||t!=='병기') && (troop==='전체'||t===troop));
    for (const type of types) {
      const pool = factionPool.map(e=>({...e,apt:'CBAS'.indexOf(e.g.aptitude?.[type] ?? '?')}));
      for (let i=0;i<pool.length-2;i++) for(let j=i+1;j<pool.length-1;j++) for(let k=j+1;k<pool.length;k++) {
        const a=pool[i],b=pool[j],c=pool[k];
        if (focusKeys.some(id=>id!==a.id && id!==b.id && id!==c.id)) continue;
        const same=(a.g.faction && a.g.faction===b.g.faction ? 1:0)+(a.g.faction && a.g.faction===c.g.faction ? 1:0)+(b.g.faction && b.g.faction===c.g.faction ? 1:0);
        const trio=[a,b,c];
        if(hanTrial&&!trio.every(e=>e.g.faction==='한')&&!trio.some(e=>ctx.status[e.g.name]==='trial')) continue;
        counts.evaluated++;
        const known=trio.every(e=>Number.isFinite(e.g.cost) && e.apt>=0 && !e.g.research_only && (faction==='전체'||e.g.faction));
        const cost=known?a.g.cost+b.g.cost+c.g.cost:null;
        const attacks=Number(a.attack)+Number(b.attack)+Number(c.attack);
        const hasSustain=a.sustain||b.sustain||c.sustain, hasControl=a.control||b.control||c.control;
        const eligibleSupport=[a,b,c].some(e=>ctx.uniques.get(e.g.unique_tactic_id)?.mechanics?.unique_active_support);
        const uniqueFit=eligibleSupport?uniqueActiveSupport([a.g,b.g,c.g],ctx).reduce((sum,r)=>sum+r.score,0)*10:0;
        const score= uniqueFit+(a.apt+b.apt+c.apt)*4+same*3+Math.min(attacks,2)*4+
          Number(hasSustain)*6+Number(hasControl)*4+a.ready+b.ready+c.ready+(cost===null?0:(ctx.cap-cost)*.6);
        if(!known) {
          counts.unknown++;
          if (focusKeys.length && trio.filter(e=>e.apt>=0).length>=2)
            push(hypotheses,{trio,type,score,reason:'장수 코스트·병종 적성 또는 고유 전법 원본 미확인'},limit);
          continue;
        }
        if (cost>ctx.cap) {
          counts.overCost++;
          if(focusKeys.length===3) push(hypotheses,{trio,type,score,cost,reason:'코스트 '+cost+'/'+ctx.cap+' 초과'},limit);
          continue;
        }
        if (!ctx.potential && trio.some(e=>e.apt===0)) {
          counts.lowAptitude++;
          if(focusKeys.length)push(hypotheses,{trio,type,score,cost,reason:'C 적성 포함으로 실전 추천 보류'},limit);
          continue;
        }
        counts.valid++;
        push(results,{trio,type,score,cost},limit);
      }
    }
    const shape = ({trio,type,score,cost,reason}) => {
      const ordered=[...trio].sort((a,b)=>Number(b.attack)-Number(a.attack)||b.apt-a.apt||b.ready-a.ready);
      if(ordered.some(e=>ctx.uniques.get(e.g.unique_tactic_id)?.mechanics?.unique_active_support)){
        const commanderOrders=ordered.map((e,i)=>[e,...ordered.filter((_,j)=>i!==j)]);
        commanderOrders.sort((a,b)=>uniqueActiveSupport(b.map(e=>e.g),ctx)[0].score-uniqueActiveSupport(a.map(e=>e.g),ctx)[0].score);
        ordered.splice(0,ordered.length,...commanderOrders[0]);
      }
      const signature=trio.map(e=>e.id).sort().join('|')+'@'+type;
      return {id:'research-'+signature,name:ordered.map(e=>e.g.name).join(' · '),troop:type,
        research:true,researchScore:score,cost,reason,
        faction:trio.every(e=>e.g.faction===trio[0].g.faction)?trio[0].g.faction:null,
        members:ordered.map(e=>({general:e.g.name,slots:[[],[]]})),
        training:ordered.map(e=>({name:e.g.name,...e.training})),
        factors:ordered.map(e=>({name:e.g.name,apt:e.g.aptitude?.[type],roles:e.roles,unique:ctx.uniques.get(e.g.unique_tactic_id)?.name,effects:e.effects}))};
    };
    return {candidates:results.map(shape),hypotheses:hypotheses.map(shape),excluded,counts};
  }

  function researchReason(template,ctx,used) {
    if (template.reason) return template.reason;
    const unready=template.training.filter(e=>e.awakened!==true);
    const usable=[...ctx.tactics].filter(([id,t])=>ctx.ownedT.has(id)&&!used.t.has(id)&&allowedTactic(t,template.troop)).length;
    return [
      ...(unready.length ? ['2번 전법 슬롯 각성 확인 필요 · '+unready.map(e=>e.name+(e.awakened===false?' (미완료)':' (미등록)')).join(', ')] : []),
      ...(usable<6 ? ['미배정 보유 전법 '+usable+'/6개 · 병종 제한과 미확인 전법 제외'] : [])
    ].join(' / ');
  }

  function buildTacticPool(options, troop, general, ctx, template) {
    if (ctx.potential || ctx.comparablePools) return potentialTactics(general,troop,template.rankLimit,ctx);
    const cache=ctx.buildTacticPools;
    const signature=JSON.stringify([general.id,troop,options,Boolean(template.research),template.rankLimit]);
    if (!cache?.has(signature)) {
      const pool=tacticsFor(options,troop,general,ctx,new Set(),template.research,template.rankLimit)
        .map(candidate=>({...candidate,id:key(candidate.name)}));
      if (!cache) return pool;
      cache.set(signature,pool);
    }
    return cache.get(signature);
  }

  function availableBuildTactics(pool,reserved,copies,member) {
    const available=[];
    for (const entry of pool) {
      if ((reserved.get(entry.id) ?? 0) >= (copies?.get(entry.id) ?? 1) ||
          member.slots.some(slot=>key(slot.name)===entry.id)) continue;
      available.push(entry);
      if (available.length===3) break;
    }
    return available;
  }

  function builds(template, index, ctx, used, withReplacements = true) {
    if (!ctx.potential && template.research && researchReason(template,ctx,used)) return [];
    // Keep several allocations of scarce tactics at every slot.
    const troop = template.troop;
    let rows = [{names:[], score:0}];
    for (const member of template.members) {
      rows = rows.flatMap(row => {
        const id = key(member.general), goal = ctx.generals.get(id);
        const reserved = new Set([...used.g,...row.names.map(key)]);
        const exact = goal && !goal.research_only && goal.s1_available!==false && ctx.ownedG.has(id) && !reserved.has(id) && ctx.status[goal.name]!=='unavailable' &&
          Number.isFinite(goal.cost) && /^[SABC]$/.test(goal.aptitude?.[troop] ?? '');
        const progress = goal && ctx.training[goal.id];
        const investment = ctx.potential ? 0 : (progress?.level ?? 0)*.16+(progress?.promoted ?? 0)*.6+(progress?.awakened===true ? 3 : 0);
        const options = exact ? [{name:goal.name,score:30+investment}] :
          withReplacements && !template.research ? replacements(member.general,troop,row.names,ctx,reserved,used.t) : [];
        return options.map(o => ({names:[...row.names,o.name],score:row.score+o.score+
          'CBAS'.indexOf(ctx.generals.get(key(o.name)).aptitude[troop])*2}));
      }).sort((a,b)=>b.score-a.score).slice(0,8);
    }
    const layouts = [];
    for (const row of rows) {
      if (row.names.length!==3 || row.names.reduce((sum,name)=>sum+ctx.generals.get(key(name)).cost,0)>ctx.cap) continue;
      if (!ctx.potential && row.names.some(name=>ctx.training[ctx.generals.get(key(name)).id]?.awakened!==true)) continue;
      const base = row.names.map(name => ({name,slots:[]}));
      const comparableBase = ctx.comparablePools ? row.names.reduce((sum,name)=>{
        const g=ctx.generals.get(key(name)), progress=ctx.training[g.id];
        return sum+30+'CBAS'.indexOf(g.aptitude[troop])*2+
          (progress?.level??0)*.16+(progress?.promoted??0)*.6+Number(progress?.awakened===true)*3;
      },0) : row.score;
      let variants = [{members:base, score:comparableBase, reserved:new Map([...used.t].map(id=>[id,1]))}];
      for (let pos=0;pos<6 && variants.length;pos++) {
        const m = Math.floor(pos/2), slot = pos%2, options = template.members[m].slots?.[slot] ?? [];
        const general=ctx.generals.get(key(row.names[m]));
        const pool=buildTacticPool(options,troop,general,ctx,template);
        variants = variants.flatMap(v => availableBuildTactics(pool,v.reserved,ctx.tacticCopies,v.members[m]).map(candidate => {
          const members = v.members.map((entry,i)=>i===m ? {...entry,slots:[...entry.slots,{name:candidate.name,level:ctx.potential?'':ctx.personalTactics[candidate.id]?.level ?? ''}]} : entry);
          return {members,score:v.score+candidate.score,reserved:new Map(v.reserved).set(candidate.id,(v.reserved.get(candidate.id) ?? 0)+1)};
        })).sort((a,b)=>b.score-a.score).slice(0,8);
      }
      for (const v of variants) {
        const team={index,troop,locked:false,members:v.members};
        const assessment=synergyReport(team,ctx);
        layouts.push({team,template,assessment,individualScore:v.score,score:v.score+assessment.score+(!ctx.potential && !ctx.comparablePools && template.research ? template.researchScore : 0)});
      }
    }
    const bestIndividual=ctx.compareIndividual
      ? layouts.reduce((best,entry)=>!best||entry.individualScore>best.individualScore?entry:best,null)
      : null;
    const strongest=layouts.sort((a,b)=>b.score-a.score).slice(0,5);
    if (bestIndividual&&!strongest.includes(bestIndividual)) strongest.push(bestIndividual);
    return strongest;
  }

  function potentialTactics(general,troop,rank,ctx) {
    const signature=JSON.stringify([general.id,troop,rank]);
    const cache=ctx.potential??ctx.comparablePools;
    if (!cache.has(signature)) {
      const pool=[...ctx.tactics].flatMap(([id,t])=>{
        if (!ctx.ownedT.has(id)||!allowedTactic(t,troop)||(rank&&t.rank!==rank)) return [];
        const fit=synergy(t,general,ctx);
        const roleFit=suitable(t,general,ctx,null);
        return [{id,name:t.name,score:power(t,general,ctx)+fit+(roleFit?3:0)}];
      }).sort((a,b)=>b.score-a.score||a.name.localeCompare(b.name,'ko'));
      cache.set(signature,pool);
    }
    return cache.get(signature);
  }

  function recommend(templates,ctx,{focus=[],troop='전체',faction='전체',hanTrial=false,limit=24}={}) {
    const focusKeys=new Set(focus.map(key).filter(Boolean));
    const neutral={...ctx,training:{},potential:new Map(),compareIndividual:limit!==1};
    const projected={...neutral,training:Object.fromEntries(
      [...neutral.ownedG].map(id=>neutral.generals.get(id)).filter(Boolean).map(g=>[g.id,{awakened:true}])
    )};
    const used=assets([]);
    const discovery=research(neutral,used,{focus,troop,faction,hanTrial,limit:640});
    const results=new Map();
    const signatures=new Set();
    let baseline=null;
    for (const template of [...templates,...discovery.candidates]) {
      const names=template.members.map(m=>key(m.general));
      if (names.length!==3||new Set(names).size!==3||!names.every(id=>neutral.ownedG.has(id))) continue;
      if (troop!=='전체'&&template.troop!==troop) continue;
      if ([...focusKeys].some(id=>!names.includes(id))) continue;
      const generals=names.map(id=>neutral.generals.get(id));
      if (faction!=='전체'&&generals.some(g=>g?.faction!==faction)) continue;
      if (hanTrial&&!generals.every(g=>g?.faction==='한')&&
          !generals.some(g=>neutral.status[g?.name]==='trial')) continue;
      const signature=JSON.stringify([template.troop,...names]);
      const scoped=JSON.stringify([signature,template.rankLimit]);
      if (signatures.has(scoped)) continue;
      signatures.add(scoped);
      const layouts=builds(template,3,neutral,used,false).filter(entry=>validate([entry.team],projected).length===0);
      for (const entry of layouts) {
        if (neutral.compareIndividual&&(!baseline||entry.individualScore>baseline.individualScore)) baseline=entry;
      }
      const [entry]=layouts;
      if (!entry) continue;
      const lineup=JSON.stringify([template.troop,names[0],...names.slice(1).sort()]);
      if (!results.has(lineup)||entry.score>results.get(lineup).score) results.set(lineup,entry);
    }
    return {results:[...results.values()].sort((a,b)=>b.score-a.score).slice(0,limit),counts:discovery.counts,baseline};
  }

  function armyPlan(templates,ctx,{faction,troop}) {
    const primary=recommend(templates,ctx,{faction,troop,limit:1}).results[0]??null;
    if (!primary || !(ctx.formationEvidence??[]).some(rule=>rule.kind==='bond')) {
      return {entry:primary,mixed:null};
    }
    let bestSame=primary;
    const factions=new Set([...ctx.ownedG].map(id=>ctx.generals.get(id)?.faction).filter(Boolean));
    for (const other of factions) {
      if (other===faction) continue;
      const candidate=recommend(templates,ctx,{faction:other,troop,limit:1}).results[0];
      if (candidate && candidate.score>bestSame.score) bestSame=candidate;
    }
    const sameFactions=bestSame.assessment.verifiedFormation.filter(rule=>rule.kind==='faction');
    if (!sameFactions.length) return {entry:primary,mixed:null};
    const lost=sameFactions.reduce((sum,rule)=>sum+rule.points,0)+2;
    let mixed=null;
    for (const bond of ctx.formationEvidence.filter(rule=>rule.kind==='bond')) {
      if (bond.troop&&bond.troop!==troop) continue;
      const ids=bond.members.map(key);
      if (new Set(ids.map(id=>ctx.generals.get(id)?.faction)).size<2) continue;
      const candidate=recommend(templates,ctx,{focus:bond.members,troop,limit:1}).results[0];
      if (candidate?.assessment.verifiedFormation.includes(bond)&&bond.points>=lost&&
          candidate.score>bestSame.score&&(!mixed||candidate.score>mixed.entry.score)) {
        mixed={entry:candidate,effect:bond.effect};
      }
    }
    return {entry:primary,mixed};
  }

  function prioritizeRecommendations(entries,teams,ctx) {
    const protectedTeams=teams.filter(t=>t.locked);
    const ready=[],preparation=[];
    for (const entry of entries) {
      const targets=teams.filter(target=>!target.locked&&!validate(
        teams.map(t=>t.index===target.index?{...entry.team,index:target.index}:t),
        ctx,protectedTeams,false).length);
      (targets.length?ready:preparation).push({entry,targets});
    }
    return [...ready,...preparation];
  }

  function observedMechanics(tactic,ctx) {
    const r=ctx.observations?.get(tactic?.id);
    return {
      activationPct:r?.activation_pct??tactic?.activation_pct??null,
      timing:r?.trigger??null,
      preparationTurns:r?.prep_turns??tactic?.prep_turns??null,
      target:r?.card_target??null,
      effects:r?.effects??null,
      durationTurns:r?.effect_duration_turns??null,
      condition:r?.condition??null,
      stacking:r?.stacking??null,
      summary:r?.description??r?.summary??null,
      source:r?.source??null
    };
  }

  function recommendationEvidence(team,ctx) {
    const members=team.members.map(m=>{
      const g=ctx.generals.get(key(m.name)), innate=ctx.uniques.get(g.unique_tactic_id);
      return {name:m.name,innate,observed:observedMechanics(innate,ctx),slots:m.slots.map(s=>{
        const tactic=ctx.tactics.get(key(s.name));
        const relations=[
          ['crit','weapon','회심과 무기 피해'],
          ['burn','burn','연소 조건과 연소 부여'],
          ['strategy','strategy','책략 역할 강화'],
          ['control','control','제어 역할 강화'],
          ['insight','weapon','통찰로 무기 공격 운용 보조'],
          ['weapon_team_trigger','weapon','무기 피해 조건과 무기 피해']
        ].filter(([own,tag])=>functionsOf(innate).includes(own)&&functionsOf(tactic).includes(tag)).map(row=>row[2]);
        if (functionsOf(innate).includes('reduce')&&functionsOf(tactic).some(tag=>['heal','support'].includes(tag))) relations.push('피해 감소와 회복·지원');
        if (functionsOf(innate).includes('combo')&&tactic.type==='돌격') relations.push('연격과 일반 공격 후 돌격');
        return {tactic,observed:observedMechanics(tactic,ctx),relations,roleFit:suitable(tactic,g,ctx,null)};
      })};
    });
    const teamLinks=members.flatMap(a=>members.flatMap(b=>{
      if(a===b)return [];
      const own=functionsOf(a.innate);
      return b.slots.flatMap(({tactic})=>{
        const tags=functionsOf(tactic);
        if(own.includes('weapon_team_trigger')&&tags.includes('weapon'))return [a.name+' 무기 피해 조건 · '+b.name+' '+tactic.name+' 무기 피해'];
        if(own.includes('burn')&&tags.includes('burn'))return [a.name+' 연소 효과 · '+b.name+' '+tactic.name+' 연소'];
        return [];
      });
    }));
    const tags=new Set(members.flatMap(m=>[...functionsOf(m.innate),...m.slots.flatMap(s=>functionsOf(s.tactic))]));
    return {members,teamLinks,roles:[...tags],prepared:members.flatMap(m=>m.slots.filter(s=>s.tactic.prep_turns>0).map(s=>s.tactic.name))};
  }

  function preparation(template, ctx, live, used, generalReason, tacticReason) {
    const ids=template.members.map(member=>key(member.general));
    const records=ids.map(id=>ctx.generals.get(id));
    if(ids.length!==3||new Set(ids).size!==3||records.some((g,i)=>!g||g.research_only||
      !ctx.ownedG.has(ids[i])||used.g.has(ids[i])||ctx.status[g.name]==='unavailable'||
      !Number.isFinite(g.cost)||! /^[SABC]$/.test(g.aptitude?.[template.troop]??''))||
      records.reduce((sum,g)=>sum+g.cost,0)>ctx.cap)return null;

    const reserved=new Set(used.t);
    const members=records.map(g=>({name:g.name,slots:[{name:'',level:''},{name:'',level:''}]}));
    const reasons=records.map(g=>({name:g.name,general:generalReason(g),slots:[]}));
    for(let j=0;j<2;j++)for(let i=0;i<records.length;i++){
      const g=records[i],locked=j===1&&ctx.training[g.id]?.awakened!==true;
      const desired=template.members[i].slots?.[j]??[];
      const candidates=tacticsFor(desired,template.troop,g,ctx,reserved,template.research,template.rankLimit);
      const available=candidates.find(t=>live.ownedT.has(key(t.name)));
      const pick=locked?candidates.find(t=>!live.ownedT.has(key(t.name)))??available:available??candidates[0];
      const occupied=!pick&&used.t.size?tacticsFor(desired,template.troop,g,ctx,new Set(),template.research,template.rankLimit)
        .find(t=>used.t.has(key(t.name))):null;
      const state=pick?tacticReason(pick.name):occupied?
        '다른 부대 사용 중: '+occupied.name:'이 병종과 역할에 맞는 미사용 보유 전법 부족';
      const reason=[locked?'각성 후 2번 슬롯 개방':'',state].filter(Boolean).join(' · ');
      reasons[i].slots[j]={name:pick?.name??'',reason};
      if(!pick)continue;
      const id=key(pick.name);reserved.add(id);
      if(!locked&&live.ownedT.has(id))members[i].slots[j]={name:pick.name,level:live.personalTactics[id]?.level??''};
    }
    const team={index:3,troop:template.troop,locked:false,members};
    return {team,template,reasons};
  }

  function distinctAllocations(branches) {
    const seen=new Set();
    const retained=[];
    branches.sort((a,b)=>b.results.length-a.results.length||b.score-a.score);
    for (const branch of branches) {
      const used=assets(branch.teams);
      const signature=JSON.stringify([[...used.g].sort(),[...used.t].sort()]);
      if (seen.has(signature)) continue;
      seen.add(signature);
      retained.push(branch);
      if (retained.length===20) break;
    }
    return retained;
  }

  function optimize(templates, teams, priority, ctx, researchFilters = null) {
    const locked = teams.filter(t=>t.locked);
    const errors = validate(locked,ctx);
    if (errors.length) return {errors,results:[]};
    ctx={...ctx,comparablePools:new Map()};
    // Only awakened cards can enter a complete current-state allocation.
    const ready={...ctx,ownedG:new Set([...ctx.ownedG].filter(id=>ctx.training[ctx.generals.get(id)?.id]?.awakened===true))};
    const discovery = researchFilters ? research(ready,assets(locked),{...researchFilters,limit:240}) : null;
    const recovery = new Map();
    let rescans=0, recovered=0;
    const order = [priority,...[0,1,2].filter(i=>i!==priority)].filter(i=>!locked.some(t=>t.index===i));
    const priorityOpen = order.includes(priority);
    let branches = [{results:[],teams:locked,score:0,total:0,highest:-Infinity}];
    for (const index of order) {
      branches = distinctAllocations(branches.flatMap(branch => {
        const used = assets(branch.teams);
        const standard = templates.flatMap(template=>builds(template,index,ctx,used))
          .sort((a,b)=>b.score-a.score).slice(0,14);
        const candidates = (discovery?.candidates ?? [])
          .filter(t=>t.members.every(m=>!used.g.has(key(m.general))) && !researchReason(t,ctx,used))
          .slice(0,18);
        const discovered = candidates.flatMap(t=>builds(t,index,ctx,used,false));
        if (discovery && candidates.length<18 && ready.ownedG.size>=used.g.size+3 &&
            ctx.ownedT.size>=used.t.size+6 && rescans<20) {
          const signature=JSON.stringify([...used.g].sort());
          if (!recovery.has(signature)) {
            recovery.set(signature,research(ready,used,{...researchFilters,limit:48}).candidates);
            rescans++;
          }
          const seen=new Set(candidates.map(t=>t.id));
          const fallback=recovery.get(signature).filter(t=>!seen.has(t.id)&&!researchReason(t,ctx,used)).slice(0,18-candidates.length);
          for (const t of fallback) {
            const variants=builds(t,index,ctx,used,false);
            if (variants.length) recovered++;
            discovered.push(...variants);
          }
        }
        discovered.sort((a,b)=>b.score-a.score).splice(12);
        const variants = [...standard,...discovered];
        return [branch,...variants.map(v=>{
          const total=branch.total+v.score;
          const highest=Math.max(branch.highest,v.score);
          // Team slots are interchangeable except for locked teams and the priority bonus.
          return {results:[...branch.results,v],teams:[...branch.teams,v.team],total,highest,
            score:total+(priorityOpen ? highest*.15 : 0)};
        })];
      }));
    }
    for (const branch of branches) {
      let results=branch.results;
      if (priorityOpen && results.length) {
        const best=results.find(v=>v.team.index===priority && v.score===branch.highest) ??
          results.find(v=>v.score===branch.highest);
        if (best.team.index!==priority) {
          const formerIndex=best.team.index;
          results=results.map(v=>{
            const index=v===best ? priority : v.team.index===priority ? formerIndex : v.team.index;
            return index===v.team.index ? v : {...v,team:{...v.team,index}};
          }).sort((a,b)=>order.indexOf(a.team.index)-order.indexOf(b.team.index));
        }
      }
      if (!validate([...locked,...results.map(v=>v.team)],ctx,locked).length) {
        return {errors:[],results,locked,discovery,searchDiagnostics:{rescans,recovered}};
      }
    }
    return {errors:['최종 자산 검사 실패'],results:[],locked,discovery,searchDiagnostics:{rescans,recovered}};
  }

  function recommendationAlternatives(team, ctx, others) {
    const used=assets([...others,team]);
    const legal=proposal=>!validate([...others,proposal],ctx,others.filter(t=>t.locked),false).length;
    return team.members.map((member,index)=>{
      const g=ctx.generals.get(key(member.name));
      const swap=(candidate,slots=member.slots)=>({...team,members:team.members.map((m,i)=>i===index?{name:candidate,slots}:m)});
      const alternativeGeneral=[...ctx.generals.values()]
        .filter(candidate=>!used.g.has(key(candidate.name))&&candidate.faction===g.faction&&ctx.ownedG.has(key(candidate.name)))
        .sort((a,b)=>Number(b.aptitude?.[team.troop]==='S')-Number(a.aptitude?.[team.troop]==='S')||a.cost-b.cost)
        .find(candidate=>legal(swap(candidate.name)));
      const alternativeTactics=member.slots.map((slot,j)=>tacticsFor([slot.name],team.troop,g,ctx,used.t,true)
        .filter(t=>legal(swap(member.name,member.slots.map((s,i)=>i===j?{...s,name:t.name}:s))))
        .slice(0,2).map(t=>t.name));
      return {name:member.name,general:alternativeGeneral?.name??null,tactics:alternativeTactics};
    });
  }

  function alternatives(team, template, memberIndex, slotIndex, teams, ctx) {
    const otherTeams = teams.filter(t=>t.index!==team.index);
    const used = assets([...otherTeams,team]).t;
    return tacticsFor(template.members[memberIndex].slots?.[slotIndex] ?? [],team.troop,
      ctx.generals.get(key(team.members[memberIndex].name)),ctx,used,template.research,template.rankLimit).slice(0,2);
  }
  return {key,read,empty,context,assets,validate,troopStatus,allowedTactic,compatibleOptions,builds,optimize,alternatives,replacements,profile,tacticsFor,synergyReport,uniqueActiveSupport,research,researchReason,readTraining,preparation,recommend,armyPlan,prioritizeRecommendations,recommendationEvidence,verifiedInteractions,interactionDetails,currentProjection,recommendationAlternatives};
})();
