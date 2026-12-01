(function () {
 'use strict';
 let overlay;
 function element(tag,text,parent){const n=document.createElement(tag);if(text)n.textContent=text;if(parent)parent.appendChild(n);return n;}
 function requestId(){const a=new Uint8Array(16);crypto.getRandomValues(a);a[6]=(a[6]&15)|64;a[8]=(a[8]&63)|128;const h=Array.from(a,x=>x.toString(16).padStart(2,'0')).join('');return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);}
 async function api(path,body){
  const token=sessionStorage.getItem('accessToken')||sessionStorage.getItem('token')||sessionStorage.getItem('authToken');
  if(!token)throw Error('Please sign in as administrator again.');
  const response=await fetch('/api/pending-queue/sequence'+path,{method:body?'POST':'GET',cache:'no-store',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  let data;try{data=await response.json();}catch(_){throw Error('Unexpected server response. Close this window and try again.');}
  if(!response.ok)throw Error(data.error||data.message||'Request failed. Please sign in again if your session expired.');
  return data;
 }
 function open(){
  if(overlay)return;
  const previousFocus=document.activeElement;
  overlay=element('div');overlay.id='qms-sequence-reset-dialog';
  Object.assign(overlay.style,{position:'fixed',inset:'0',background:'#0009',zIndex:11000,display:'grid',placeItems:'center',padding:'16px'});
  const panel=element('section','',overlay);panel.setAttribute('role','dialog');panel.setAttribute('aria-modal','true');panel.setAttribute('aria-label','Reset ticket number sequence');panel.tabIndex=-1;
  Object.assign(panel.style,{background:'#fff',color:'#172033',borderRadius:'12px',padding:'24px',width:'min(100%,650px)',maxHeight:'90vh',overflow:'auto',boxShadow:'0 16px 50px #0005'});
  element('h2','Reset Ticket Number Sequence',panel);
  element('p','Restart numbering from 001 with the existing department prefix. All old tickets keep their IDs, printed numbers, status, timestamps, queue position and report history.',panel);
  element('p','You can reset at any time — including when waiting, called, serving, held or skipped tickets still exist. Those tickets are not deleted, closed or renumbered. After reset, the next new ticket uses the same prefix plus 001. Duplicate printed numbers may appear across series; operators distinguish them by time and ticket ID.',panel);
  const status=element('p','Loading departments...',panel);status.setAttribute('role','status');status.style.whiteSpace='pre-line';
  const list=element('div','',panel);Object.assign(list.style,{maxHeight:'35vh',overflow:'auto',margin:'12px 0'});
  const label=element('label','Type RESET NUMBERING to confirm:',panel);label.htmlFor='qms-sequence-confirm';
  const confirmation=element('input','',panel);confirmation.id='qms-sequence-confirm';confirmation.autocomplete='off';Object.assign(confirmation.style,{display:'block',width:'100%',boxSizing:'border-box',padding:'10px',margin:'8px 0 16px',color:'#172033',background:'#fff',border:'1px solid #64748b'});
  const actions=element('div','',panel);Object.assign(actions.style,{display:'flex',gap:'12px',flexWrap:'wrap'});
  const submit=element('button','Reset selected numbering',actions);submit.type='button';submit.disabled=true;
  const close=element('button','Cancel',actions);close.type='button';
  for(const b of [submit,close])Object.assign(b.style,{padding:'10px 16px',border:'1px solid #64748b',borderRadius:'6px',color:'#172033',background:'#f1f5f9',cursor:'pointer'});
  let busy=false,done=false,uncertain=false,payload=null;const choices=[];
  function update(){submit.disabled=busy||done||(!uncertain&&(confirmation.value!=='RESET NUMBERING'||!choices.some(x=>x.check.checked)));}
  function dismiss(){if(busy)return;document.removeEventListener('keydown',keys);overlay.remove();overlay=null;if(previousFocus&&previousFocus.isConnected)previousFocus.focus();}
  function keys(e){if(e.key==='Escape'){e.preventDefault();dismiss();}if(e.key==='Tab'){
   const focusable=Array.from(panel.querySelectorAll('button,input')).filter(n=>!n.disabled);const first=focusable[0],last=focusable[focusable.length-1];
   if(e.shiftKey&&(document.activeElement===first||document.activeElement===panel)){e.preventDefault();last.focus();}
   else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
  }}
  close.onclick=dismiss;confirmation.oninput=update;document.addEventListener('keydown',keys);document.body.appendChild(overlay);panel.focus();
  api('').then(data=>{
   if(!panel.isConnected)return;
   const allLabel=element('label','',list);allLabel.style.display='block';const all=element('input','',allLabel);all.type='checkbox';allLabel.appendChild(document.createTextNode(' Select all departments'));
   for(const d of data.departments){const row=element('label','',list);Object.assign(row.style,{display:'block',padding:'10px 0',borderBottom:'1px solid #e2e8f0'});
    const check=element('input','',row);check.type='checkbox';
    // Live / skipped tickets never disable selection.
    check.disabled=false;
    const liveNote=d.activeTickets>0?' — live queue: '+d.activeTickets+' (does not block)':'';
    const skippedNote=d.historicalSkippedTickets>0?' — history: '+d.historicalSkippedTickets+' skipped (does not block)':'';
    row.appendChild(document.createTextNode(' '+d.name+' — current: '+d.current_sequence+'; restart: '+d.nextAfterReset+liveNote+skippedNote));
    choices.push({check,data:d});check.onchange=update;
   }
   all.onchange=()=>{for(const c of choices)c.check.checked=all.checked;update();};
   status.textContent=data.departments.length?'Select the department(s) to restart. Live and historical tickets never block numbering reset.':'No departments found.';
  }).catch(e=>{if(panel.isConnected)status.textContent=e.message;});
  submit.onclick=async()=>{
   if(submit.disabled)return;
   if(!payload)payload={requestId:requestId(),confirmation:'RESET NUMBERING',departments:choices.filter(c=>c.check.checked).map(c=>({id:c.data.id,current_sequence:c.data.current_sequence,reset_id:c.data.reset_id,prefix:c.data.prefix}))};
   busy=true;close.disabled=true;confirmation.disabled=true;list.querySelectorAll('input').forEach(n=>n.disabled=true);update();status.textContent='Applying reset. Please wait...';
   try{const result=await api('/reset',payload);done=true;status.textContent=result.message+'\n'+result.departments.map(d=>d.name+': next ticket '+d.nextNumber).join('\n');close.textContent='Done';}
   catch(e){uncertain=true;status.textContent=e.message+'\nYou may retry this same request safely, or close and preview again.';submit.textContent='Retry same request';}
   finally{busy=false;close.disabled=false;update();}
  };
 }
 window.HitzQmsSequenceReset={open};
})();
