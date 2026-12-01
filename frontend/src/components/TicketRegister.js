import React,{useState} from 'react';
import {apiService} from '../services/apiService';
export default function TicketRegister(){
 const [open,setOpen]=useState(false),[mode,setMode]=useState('today'),[start,setStart]=useState(''),[end,setEnd]=useState('');
 const [data,setData]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function load(page=1){setBusy(true);setError('');try{setData(await apiService.get('/pending-queue/register?'+new URLSearchParams({mode,startDate:start,endDate:end,page})));}catch(e){setError(e.message);setData(null);}finally{setBusy(false);}}
 function change(fn,value){fn(value);setData(null);}
 return <><button type="button" className="header-action-btn" onClick={()=>{setOpen(true);load();}}>All Tickets</button>
 {open&&<div style={{position:'fixed',inset:0,background:'#0009',zIndex:10000,display:'grid',placeItems:'center',padding:16}}><section role="dialog" aria-modal="true" aria-label="All tickets" style={{background:'white',color:'#172033',padding:20,borderRadius:12,width:'min(1100px,100%)',maxHeight:'90vh',display:'flex',flexDirection:'column',gap:12}}>
 <h2>Ticket Register</h2><div style={{display:'flex',gap:12,flexWrap:'wrap'}}><label>Period <select value={mode} disabled={busy} onChange={e=>change(setMode,e.target.value)}><option value="today">Today</option><option value="custom">Custom date range</option></select></label>
 {mode==='custom'&&<><label>From <input type="date" value={start} disabled={busy} onChange={e=>change(setStart,e.target.value)}/></label><label>Through <input type="date" value={end} disabled={busy} onChange={e=>change(setEnd,e.target.value)}/></label></>}
 <button disabled={busy} onClick={()=>load()}>Show tickets</button><button onClick={()=>setOpen(false)}>Close</button></div>
 <div role="status">{busy?'Loading…':error}</div>
 {data&&<><div style={{overflow:'auto',minHeight:0}}><table style={{width:'100%',textAlign:'left',borderCollapse:'collapse'}}><thead><tr>{['Ticket','Department','Counter','Status','Issued (Pakistan time)'].map(t=><th key={t} style={{padding:10}}>{t}</th>)}</tr></thead><tbody>{data.tickets.map(t=><tr key={t.id}>{[t.ticket_number,t.department,t.counter_number||'—',t.queue_closed_at?'Closed without service':t.status,new Date(t.generated_at).toLocaleString('en-GB',{timeZone:'Asia/Karachi'})].map((v,i)=><td key={i} style={{padding:10,borderTop:'1px solid #ddd'}}>{v}</td>)}</tr>)}</tbody></table>{data.tickets.length===0&&<p>No tickets in this period.</p>}</div>
 <footer><div style={{display:'flex',gap:14,flexWrap:'wrap'}}>{Object.entries(data.counts).map(([k,v])=><span key={k}><strong>{k==='closed'?'Closed without service':k}: </strong>{v}</span>)}</div><div style={{display:'flex',gap:12,marginTop:12}}><button disabled={busy||data.page<=1} onClick={()=>load(data.page-1)}>Previous</button><span>Page {data.page} of {Math.max(1,Math.ceil(data.counts.total/data.pageSize))} · {data.counts.total} tickets</span><button disabled={busy||data.page*data.pageSize>=data.counts.total} onClick={()=>load(data.page+1)}>Next</button></div></footer></>}
 </section></div>}</>;
}
