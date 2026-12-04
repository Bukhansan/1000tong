'use strict';
const AssetReset=(()=>{
  const elements=()=>({dialog:document.getElementById('owned-reset-dialog'),
    title:document.getElementById('owned-reset-title'),text:document.getElementById('owned-reset-text'),
    confirm:document.getElementById('owned-reset-confirm'),cancel:document.getElementById('owned-reset-cancel')});
  function open(kind) {
    if(!['generals','tactics'].includes(kind))return;
    const {dialog,title,text,confirm,cancel}=elements();
    const label=kind==='generals'?'보유장수':'보유전법';
    title.textContent=label+' 초기화';
    text.textContent=label+' 정보가 모두 초기화됩니다.\n\n초기화 후에는 스크린샷을 다시 업로드하거나 직접 등록해야 합니다.\n\n그래도 초기화하시겠습니까?';
    cancel.onclick=()=>dialog.close();
    confirm.onclick=()=>{
      const before=structuredClone(state);
      if(kind==='generals') {
        state.ownedGenerals=[];
        state.trialGenerals=[];
        state.generalTraining={};
        state.inventory.cards={};
      } else {
        state.ownedTactics=[];
        state.inventory.tactics={};
        for(const row of Object.values(state.inventory.cards)){
          row.prior.transferred=null;
          for(const card of row.copies??[])card.transferred=null;
        }
      }
      state.ocrHashes=[];
      if(!saveState()){
        if(!Object.hasOwn(before,'ocrHashes'))delete state.ocrHashes;
        if(!Object.hasOwn(before,'generalTraining'))delete state.generalTraining;
        Object.assign(state,before);
        showToast('초기화를 저장하지 못했습니다.');
        return;
      }
      LocalOCR.clearTransient();
      updateHeaderCounts();
      renderTrialGenerals();
      renderGenerals();
      renderTactics();
      renderArmyDecks();
      dialog.close();
      showToast(label+' 초기화 완료');
    };
    dialog.showModal();cancel.focus();
  }
  return {open};
})();
