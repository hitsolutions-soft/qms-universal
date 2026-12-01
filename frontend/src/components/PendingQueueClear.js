import React, { useState } from 'react';
import { apiService } from '../services/apiService';
export default function PendingQueueClear() {
  const [open,setOpen]=useState(false),[mode,setMode]=useState('today');
  const [startDate,setStart]=useState(''),[endDate,setEnd]=useState('');
  const [preview,setPreview]=useState(null),[message,setMessage]=useState(''),[busy,setBusy]=useState(false);
  const change=(fn,value)=>{fn(value);setPreview(null);setMessage('');};
  async function run(clear=false) {
    setBusy(true);setMessage('');
    try {
      if(clear){ const result=await apiService.post('/pending-queue/clear',{previewId:preview.id,confirmation:'CLEAR PENDING'});
        setMessage(`${result.cleared} tickets closed without service. History preserved. ${result.excludedSincePreview} no longer eligible.`);setPreview(null);
        window.dispatchEvent(new Event('qms-pending-queue-cleared'));
      }else setPreview(await apiService.post('/pending-queue/preview',{mode,startDate,endDate}));
    }catch(e){setMessage(e.message||'Request failed.');}finally{setBusy(false);}
  }
  return <><button type="button" className="header-action-btn" onClick={()=>window.HitzQmsSequenceReset.open()}>Reset Ticket Number Sequence</button><button type="button" className="header-action-btn" onClick={()=>setOpen(true)}>Clear Pending Tickets</button>
    {open&&<div style={{position:'fixed',inset:0,background:'#0008',zIndex:10000,display:'grid',placeItems:'center',padding:16}}>
      <section role="dialog" aria-modal="true" aria-label="Clear pending tickets" style={{background:'#fff',color:'#172033',borderRadius:12,padding:24,width:'min(100%,520px)',maxHeight:'85vh',overflow:'auto'}}>
        <h2>Clear Pending Tickets</h2><p>Only waiting tickets are closed. Completed, called, serving and held tickets are unchanged. Report history and numbering are preserved.</p>
        <label>Period <select disabled={busy} value={mode} onChange={e=>change(setMode,e.target.value)}><option value="today">Today</option><option value="custom">Custom date range</option></select></label>
        {mode==='custom'&&<div><label>From <input type="date" disabled={busy} value={startDate} onChange={e=>change(setStart,e.target.value)}/></label><label> Through <input type="date" disabled={busy} value={endDate} onChange={e=>change(setEnd,e.target.value)}/></label></div>}
        <p>Dates use Pakistan time (Asia/Karachi), including both selected dates.</p>
        {preview&&<p><strong>{preview.count} pending tickets</strong> from {preview.range.startDate} through {preview.range.endDate}. Confirm to close these tickets without service. Tickets issued after this preview are excluded.</p>}
        <p role="status">{message}</p><div style={{display:'flex',gap:12,flexWrap:'wrap'}}><button disabled={busy} onClick={()=>run(false)}>Preview</button>
        {preview&&preview.count>0&&<button disabled={busy} onClick={()=>run(true)}>Confirm clear {preview.count} pending tickets</button>}
        <button disabled={busy} onClick={()=>{setOpen(false);setPreview(null);setMessage('');}}>Close</button></div>
      </section></div>}
  </>;
}
