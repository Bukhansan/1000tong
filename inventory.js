'use strict';

const Inventory = (() => {
  const blank = () => ({level:null,promoted:null,awakened:null,status:null});
  const statusValues=['영구','체험','등용'];
  function card(row={}) {
    return {
      transferred:typeof row.transferred==='boolean'?row.transferred:null,
      level:Number.isInteger(row.level)&&row.level>=1&&row.level<=50?row.level:null,
      promoted:Number.isInteger(row.promoted)&&row.promoted>=0?row.promoted:null,
      awakened:typeof row.awakened==='boolean'?row.awakened:null,
      status:statusValues.includes(row.status)?row.status:null
    };
  }
  function read(value) {
    const cards=Object.create(null),tactics=Object.create(null);
    for(const [key,row] of Object.entries(value?.cards ?? {})) {
      if(!row || typeof row!=='object') continue;
      const copies=Array.isArray(row.copies)?row.copies.filter(x=>x && typeof x.id==='string').map(x=>({id:x.id,...card(x)})):null;
      cards[key]={copies,main:copies?.some(c=>c.id===row.main)?row.main:copies?.[0]?.id ?? null,prior:card(row.prior ?? {}),...(row.pendingOwnership===true?{pendingOwnership:true}:{})};
    }
    for(const [key,row] of Object.entries(value?.tactics ?? {})) {
      if(!row || typeof row!=='object') continue;
      tactics[key]={rubbing:typeof row.rubbing==='boolean'?row.rubbing:null,learned:typeof row.learned==='boolean'?row.learned:null,
        count:Number.isSafeInteger(row.count)&&row.count>=0?row.count:null,
        ...(Number.isSafeInteger(row.rubbingCount)&&row.rubbingCount>=0?{rubbingCount:row.rubbingCount}:{}),
        level:Number.isInteger(row.level)&&row.level>=1&&row.level<=10?row.level:null,
        ...(Number.isInteger(row.trainingProgress)&&row.trainingProgress>=0&&row.trainingProgress<=100?{trainingProgress:row.trainingProgress}:{}),
        ...([0,1].includes(row.observedRemaining)?{observedRemaining:row.observedRemaining}:{})};
    }
    return {version:1,cards,tactics};
  }
  function main(entry) {
    return entry?.copies?.find(row=>row.id===entry.main) ?? entry?.prior ?? blank();
  }
  const renamed = [
    ['g-dd0296bb87badb09','장온','장윤'],
    ['g-6b7bd06570950753','전무','진무'],
    ['g-43b7f65a301ec48f','손우정','순우경']
  ];
  const canonical = new Map(renamed.flatMap(([,old,name])=>[[old,name],[name,name]]));
  const generalName = name => canonical.get(name) ?? name;
  const mergeKnown = (left,right) => Object.fromEntries(
    [...new Set([...Object.keys(left),...Object.keys(right)])].map(k=>[k,left[k]??right[k]]));
  function migrateGeneralNames(data) {
    for(const field of ['ownedGenerals','trialGenerals','customTrialPool'])
      if(Array.isArray(data[field]))data[field]=[...new Set(data[field].map(generalName))];
    for(const team of data.armies??[])for(const member of team.members??[])member.name=generalName(member.name);
    for(const deck of data.customDecks??[])for(const member of deck?.members??[])
      if(typeof member?.general==='string')member.general=generalName(member.general);
    for(const [id,old,name] of renamed) {
      for(const key of [name,old]){
        const cards=data.inventory?.cards, legacy=cards?.[key];
        if(legacy){
          const current=cards[id];
          if(!current)cards[id]=legacy;
          else {
            const copies=new Map((current.copies??[]).map(c=>[c.id,c]));
            for(const c of legacy.copies??[])copies.set(c.id,mergeKnown(copies.get(c.id)??{},c));
            current.copies=current.copies||legacy.copies?[...copies.values()]:null;
            current.main=current.main??legacy.main??current.copies?.[0]?.id??null;
            current.prior=mergeKnown(current.prior,legacy.prior);
            if(legacy.pendingOwnership&&current.prior.status===null&&!data.ownedGenerals?.includes(name)&&!current.copies?.length)current.pendingOwnership=true;
          }
          delete cards[key];
        }
        const training=data.generalTraining;
        if(training?.[key]){
          training[id]=mergeKnown(training[id]??{},training[key]);
          delete training[key];
        }
      }
    }
  }
  function reconcile(previous,generals,owned,training) {
    const data=read(previous), names=new Set(owned);
    for(const g of generals) {
      if(!data.cards[g.id] && (names.has(g.name)||training?.[g.id]))
        data.cards[g.id]={copies:null,main:null,prior:card(training?.[g.id])};
    }
    return data;
  }
  return {read,main,card,reconcile,statusValues,generalName,migrateGeneralNames};
})();
