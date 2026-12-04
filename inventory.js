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
        level:Number.isInteger(row.level)&&row.level>=1&&row.level<=10?row.level:null,
        ...(Number.isInteger(row.trainingProgress)&&row.trainingProgress>=0&&row.trainingProgress<=100?{trainingProgress:row.trainingProgress}:{}),
        ...([0,1].includes(row.observedRemaining)?{observedRemaining:row.observedRemaining}:{})};
    }
    return {version:1,cards,tactics};
  }
  function main(entry) {
    return entry?.copies?.find(row=>row.id===entry.main) ?? entry?.prior ?? blank();
  }
  function reconcile(previous,generals,owned,training) {
    const data=read(previous), names=new Set(owned);
    for(const g of generals) {
      if(!data.cards[g.id] && (names.has(g.name)||training?.[g.id]))
        data.cards[g.id]={copies:null,main:null,prior:card(training?.[g.id])};
    }
    return data;
  }
  return {read,main,card,reconcile,statusValues};
})();
