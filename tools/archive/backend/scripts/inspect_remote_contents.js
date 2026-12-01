const { createClient } = require('@supabase/supabase-js');
require('dotenv').config({ path: './.env' });

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false }
});

async function inspectContents() {
  const { data: depts } = await supabase.from('departments').select('id, name, code, prefix, created_at');
  console.log('Departments:', JSON.stringify(depts, null, 2));

  const { data: counters } = await supabase.from('counters').select('id, counter_number, name, department_id, status');
  console.log('Counters:', JSON.stringify(counters, null, 2));

  const { data: tickets } = await supabase.from('tickets').select('id, ticket_number, status, generated_at').limit(5);
  console.log('Sample Tickets (first 5 of 17):', JSON.stringify(tickets, null, 2));

  const { data: recentTicket } = await supabase.from('tickets').select('id, ticket_number, status, generated_at').order('generated_at', { ascending: false }).limit(3);
  console.log('Recent Tickets:', JSON.stringify(recentTicket, null, 2));
}

inspectContents().catch(console.error);
