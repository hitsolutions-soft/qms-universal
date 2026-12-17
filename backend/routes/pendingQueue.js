const express = require('express');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { PendingQueueService } = require('../services/pendingQueueService');
const localDAL = require('../config/localDAL');
const router = express.Router();
// Local installer readiness contains no ticket or administrator information.
router.get('/sequence-readiness',async(req,res)=>{
 const remote=req.socket.remoteAddress;
 if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(remote))return res.sendStatus(403);
 try{
  await localDAL.pool.query('SELECT department_id,reset_at,request_id FROM qms_sequence_reset_state LIMIT 0');
  await localDAL.pool.query('SELECT id,admin_id,selection,result FROM qms_sequence_reset_requests LIMIT 0');
  res.json({ready:true,feature:'sequence-restart-v1'});
 }catch(_){res.status(503).json({ready:false});}
});
router.use(authenticateToken, requireAdmin);
const {SequenceResetService}=require('../services/sequenceResetService');
router.get('/sequence',async(req,res)=>{
 try{res.json(await new SequenceResetService(localDAL.pool).list());}
 catch(e){res.status(e.status||500).json({error:e.status?e.message:'Cannot load numbering. Check the server log.'});}
});
router.post('/sequence/reset',async(req,res)=>{
 try{
  const result=await new SequenceResetService(localDAL.pool).reset(req.user.id,req.user.username||'Administrator',req.body);
  const io=req.app.get('io');
  if(io){io.emit('ticket-sequence-reset',{resetAt:result.resetAt,departments:result.departments,supervisorOverride:Boolean(result.supervisorOverride)});}
  res.json(result);
 }catch(e){console.error('Sequence restart:',e.message);res.status(e.status||500).json({error:e.status?e.message:'Numbering restart failed. Check the server log before retrying.'});}
});
router.post('/preview', async (req,res) => {
 try { res.json(await new PendingQueueService(localDAL.pool).preview(req.user.id,req.body)); }
 catch(e) { res.status(e.status||500).json({error:e.message}); }
});
router.post('/clear', async (req,res) => {
 try {
  if(req.body.confirmation!=='CLEAR PENDING') return res.status(400).json({error:'Confirmation required.'});
  const result=await new PendingQueueService(localDAL.pool).clear(req.user.id,req.user.username||'Administrator',req.body.previewId);
  const io=req.app.get('io'); if(io)io.emit('pending-queue-cleared',{cleared:result.cleared});
  try {
    const { requestCloudSync } = require('../utils/requestCloudSync');
    requestCloudSync('clear_pending');
  } catch (_) {}
  res.json(result);
 } catch(e) { res.status(e.status||500).json({error:e.message}); }
});
router.get('/register',async(req,res)=>{
 let client;
 try {
  const {dateRange}=require('../services/pendingQueueService');
  const range=dateRange(req.query);
  const page=Math.max(1,Math.min(100000,parseInt(req.query.page,10)||1));
  client=await localDAL.pool.connect();
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const params=[range.start,range.end];
  const where='COALESCE(t.generated_at,t.created_at)>=$1 AND COALESCE(t.generated_at,t.created_at)<$2';
  const counts=await client.query(`SELECT COUNT(*)::int total,
    COUNT(*) FILTER(WHERE status='waiting')::int waiting,
    COUNT(*) FILTER(WHERE status IN ('called','serving'))::int serving,
    COUNT(*) FILTER(WHERE status='completed')::int completed,
    COUNT(*) FILTER(WHERE status='hold')::int held,
    COUNT(*) FILTER(WHERE status='skipped')::int skipped,
    COUNT(*) FILTER(WHERE queue_closed_at IS NOT NULL)::int closed,
    COUNT(*) FILTER(WHERE status='cancelled' AND queue_closed_at IS NULL)::int cancelled
    FROM tickets t WHERE ${where}`,params);
  const rows=await client.query(`SELECT t.id,t.ticket_number,t.status,t.queue_closed_at,
    COALESCE(t.generated_at,t.created_at) generated_at,d.name department,c.counter_number
    FROM tickets t LEFT JOIN departments d ON d.id=t.department_id LEFT JOIN counters c ON c.id=t.assigned_counter_id
    WHERE ${where} ORDER BY COALESCE(t.generated_at,t.created_at) DESC,t.id DESC LIMIT 50 OFFSET $3`,[...params,(page-1)*50]);
  await client.query('COMMIT');res.json({tickets:rows.rows,counts:counts.rows[0],page,pageSize:50,range});
 }catch(e){if(client)await client.query('ROLLBACK');res.status(e.status||500).json({error:e.message});}
 finally{if(client)client.release();}
});
module.exports=router;
