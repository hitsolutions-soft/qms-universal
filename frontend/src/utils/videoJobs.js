function qmsShowVideoJobs(api) {
  if (window.qmsVideoJobsPanel) { window.qmsVideoJobsPanel.refresh(); return; }
  const panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;right:20px;top:20px;max-width:430px;max-height:70vh;overflow:auto;padding:18px;background:#102137;color:white;border:1px solid #38bdf8;border-radius:12px;z-index:2147483647;box-shadow:0 6px 24px #0005;font:14px/1.5 sans-serif';
  const heading=document.createElement('strong');heading.textContent='Server video jobs';panel.appendChild(heading);
  const close=document.createElement('button');close.textContent='Close';close.style.cssText='float:right;margin-left:15px;color:white;background:#334155;padding:4px 10px;border-radius:4px';panel.appendChild(close);
  const list=document.createElement('div');panel.appendChild(list);document.body.appendChild(panel);
  let stopped=false,busy=false;
  async function refresh(){
    if(stopped||busy)return;busy=true;
    try{
      const response=await api.get('/media/jobs');if(stopped)return;
      list.textContent='';const jobs=(response.jobs||[]).slice(0,12);
      if(!jobs.length)list.textContent='No processing jobs yet.';
      for(const job of jobs){
        const row=document.createElement('div');row.style.cssText='padding:12px 0;border-bottom:1px solid #475569;overflow-wrap:anywhere';
        const title=document.createElement('div');title.textContent=job.originalFilename;row.appendChild(title);
        const status=document.createElement('div');status.textContent=(job.cancelRequested?'Cancelling':job.status)+' — '+job.progress+'%';row.appendChild(status);
        if(job.error){const message=document.createElement('div');message.style.color='#fca5a5';message.textContent=job.error;row.appendChild(message);}
        if(['queued','inspecting','converting','validating'].includes(job.status)&&!job.cancelRequested){
          const cancel=document.createElement('button');cancel.textContent='Cancel this video';cancel.style.cssText='margin-top:8px;background:#b91c1c;color:white;padding:6px 12px;border-radius:4px';
          cancel.onclick=async()=>{cancel.disabled=true;cancel.textContent='Cancelling…';try{await api.post('/media/jobs/'+job.id+'/cancel',{});await refresh();}catch(e){cancel.textContent=e.message||'Cancellation failed';cancel.disabled=false;}};row.appendChild(cancel);
        }
        list.appendChild(row);
      }
    }catch(e){if(!stopped)list.textContent=e.message||'Cannot read video jobs.';}finally{busy=false;}
  }
  const timer=setInterval(refresh,3000);
  close.onclick=()=>{stopped=true;clearInterval(timer);panel.remove();window.qmsVideoJobsPanel=null;};
  window.qmsVideoJobsPanel={refresh};refresh();
}

async function qmsWaitForPreparedVideo(api, response, onProgress) {
  if (!response || !response.processing || !/^[a-f0-9]{32}$/.test(response.jobId)) throw new Error('Invalid video processing response.');
  const panel = document.createElement('div');
  panel.setAttribute('role', 'status');
  panel.style.cssText = 'position:fixed;bottom:24px;right:24px;max-width:360px;padding:18px;background:#102137;color:white;border:1px solid #38bdf8;border-radius:12px;z-index:2147483647;box-shadow:0 6px 24px #0005;font:15px/1.5 sans-serif';
  document.body.appendChild(panel);
  let failures = 0;
  try {
    qmsShowVideoJobs(api);
    panel.textContent = 'Upload received. Preparing video on the server. This can take longer than the video duration.';
    while (true) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      let value;
      try { value = await api.get('/media/jobs/' + response.jobId); failures = 0; }
      catch (err) {
        if (++failures >= 12) throw new Error('Cannot check processing status. The server may still be preparing the video. Reopen the media list before uploading again.');
        panel.textContent = 'Reconnecting to video processing status. Keep this page open.';
        continue;
      }
      const job = value && value.job;
      if (!job) throw new Error('Processing status missing. Check the media list.');
      if (['failed', 'cancelled'].includes(job.status)) throw new Error(job.error || 'Video processing failed.');
      if (job.status === 'ready') { if (onProgress) onProgress(100); return job.result; }
      const labels = { queued: 'Uploaded; waiting in the server processing queue', inspecting: 'Checking uploaded video', converting: 'Preparing compatible video', validating: 'Checking the complete video and audio', publishing: 'Saving verified video' };
      panel.textContent = (labels[job.status] || 'Processing video') + ' (' + job.progress + '%). Keep this page open. Your current display continues playing.';
      if (onProgress) onProgress(Math.min(99, 50 + Math.floor(job.progress / 2)));
    }
  } finally { panel.remove(); }
}

export {qmsShowVideoJobs,qmsWaitForPreparedVideo};
