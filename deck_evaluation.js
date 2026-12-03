'use strict';
const DeckEvaluation = (() => {
  const dimensions=[
    ['공격력','#e77b7b',['weapon','strategy']],
    ['방어력','#79bde9',['reduce','support']],
    ['유지력','#78cba0',['heal']],
    ['제어력','#c5a4ed',['control']],
    ['안정성','#e7c35c',['activation']]
  ];
  function evaluate(draft,ctx,research) {
    const ids=members=>members.map(m=>Army.key(m.name??m.general)).sort().join('|');
    const match=research.find(t=>!t.research&&t.troop===draft.troop&&ids(t.members)===ids(draft.members));
    const coverage=Object.fromEntries(dimensions.map(([label])=>[label,null]));
    const tactics=draft.members.flatMap(m=>m.slots).filter(s=>s.name);
    const empty={match,coverage,completion:null,filled:tactics.length,styles:[]};
    if(!match||match.members.length!==3)return empty;
    const features=name=>{
      const t=ctx.tactics.get(Army.key(name));
      if(!t?.summary)return null;
      const tags=new Set([...Army.profile(t),...(t.mechanics?.tags??[])]);
      if(typeof t.activation_pct==='number') tags.add('activation');
      return tags;
    };
    let commander=0, slotTotal=0;
    const evidence=[];
    for(const [i,planned] of match.members.entries()){
      const member=draft.members.find(m=>Army.key(m.name)===Army.key(planned.general));
      if(!member)return empty;
      if(i===0&&draft.members[0]===member)commander=1;
      for(const [j,choices] of planned.slots.entries()){
        const primary=choices[0], actual=member.slots[j]?.name;
        const target=features(primary), selected=actual?features(actual):new Set();
        const exact=Boolean(actual&&Army.key(actual)===Army.key(primary));
        const approvedAlternative=choices.slice(1).some(name=>Army.key(actual)===Army.key(name));
        if(!exact&&(!target||!selected||!target.size))return empty;
        const retained=target&&selected?[...target].filter(tag=>selected.has(tag)):[];
        const fit=exact?1:approvedAlternative?retained.length/target.size:0;
        slotTotal+=fit;
        evidence.push({target,retained:exact?[...(target??[])]:retained});
      }
    }
    for(const [name,,tags] of dimensions){
      if(evidence.some(e=>e.target==null))continue;
      const relevant=evidence.filter(e=>tags.some(tag=>e.target.has(tag)));
      if(relevant.length)coverage[name]=Math.round(100*relevant.filter(e=>tags.some(tag=>e.retained.includes(tag))).length/relevant.length);
    }
    // Commander continuity is 10%; reference-slot identity and verified alternative functions are 90%.
    return {...empty,completion:Math.round(commander*10+slotTotal/6*90),
      styles:dimensions.filter(([name])=>coverage[name]>0)};
  }
  return {evaluate,dimensions};
})();
