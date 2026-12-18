const bcrypt = require('bcryptjs');
class LoginLockoutService {
  constructor(pool) { this.pool = pool; }
  async policy() {
    const {rows}=await this.pool.query('SELECT max_attempts,lock_minutes FROM qms_login_policy WHERE id=1');
    if(!rows[0]) throw new Error('Login policy migration is not ready.');
    return {maxAttempts:rows[0].max_attempts,lockMinutes:rows[0].lock_minutes};
  }
  async save(input,adminId) {
    const {maxAttempts,lockMinutes}=input;
    if(!Number.isInteger(maxAttempts)||maxAttempts<3||maxAttempts>10||!Number.isInteger(lockMinutes)||lockMinutes<1||lockMinutes>1440) {
      const e=new Error('Choose 3–10 attempts and 1–1440 whole minutes.');e.status=400;throw e;
    }
    await this.pool.query('UPDATE qms_login_policy SET max_attempts=$1,lock_minutes=$2,updated_by=$3,updated_at=NOW() WHERE id=1',[maxAttempts,lockMinutes,adminId]);
    return {maxAttempts,lockMinutes};
  }
  async verify(userId,password) {
    const policy=await this.policy();
    // Phase 1: Lightweight read (no row lock held across CPU-intensive bcrypt.compare)
    const {rows:preRows}=await this.pool.query(
      'SELECT id,password,login_attempts,lock_until,is_active,is_deleted,clock_timestamp() AS now FROM users WHERE id=$1',
      [userId]
    );
    const preUser=preRows[0];
    if(!preUser||preUser.is_active===false||preUser.is_deleted===true){return {valid:false};}
    const preNow=new Date(preUser.now).getTime(),preUntil=preUser.lock_until?new Date(preUser.lock_until).getTime():0;
    if(preUntil>preNow){return this.locked(preUntil,preNow);}

    const hashSnapshot=typeof preUser.password==='string'?preUser.password:'';
    const valid=hashSnapshot.startsWith('$2')&&await bcrypt.compare(password,hashSnapshot);

    // Phase 2: Short atomic lock strictly for state transition (no bcrypt inside transaction)
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='5s'");
      const {rows}=await client.query('SELECT id,password,login_attempts,lock_until,is_active,is_deleted FROM users WHERE id=$1 FOR UPDATE',[userId]);
      const user=rows[0];
      if(!user||user.is_active===false||user.is_deleted===true){await client.query('COMMIT');return {valid:false};}
      const {rows:clock}=await client.query('SELECT clock_timestamp() AS now');
      const now=new Date(clock[0].now).getTime(),until=user.lock_until?new Date(user.lock_until).getTime():0;
      if(until>now){await client.query('COMMIT');return this.locked(until,now);}
      // If password hash rotated mid-flight, refuse stale valid result safely
      const stillMatchesHash=valid&&user.password===hashSnapshot;
      if(stillMatchesHash){await client.query('UPDATE users SET login_attempts=0,lock_until=NULL WHERE id=$1',[userId]);await client.query('COMMIT');return {valid:true};}
      // An expired lock starts a fresh attempt window. Requests during lock never extend it.
      const attempts=until?0:Number(user.login_attempts||0);
      const next=attempts+1,lock=next>=policy.maxAttempts?new Date(now+policy.lockMinutes*60000):null;
      await client.query('UPDATE users SET login_attempts=$2,lock_until=$3 WHERE id=$1',[userId,next,lock]);
      await client.query('COMMIT');
      return lock?this.locked(lock.getTime(),now):{valid:false};
    }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  }
  locked(until,now){const retryAfterSeconds=Math.max(1,Math.ceil((until-now)/1000));return {valid:false,locked:true,lockedUntil:new Date(until).toISOString(),retryAfterSeconds,message:`Account temporarily locked. Try again in ${Math.ceil(retryAfterSeconds/60)} minute(s). It unlocks automatically.`};}
}
module.exports=LoginLockoutService;
