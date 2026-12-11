import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {safePath} from '../../scripts/release/config.mjs';
import {transactionBody} from '../../scripts/release/database.mjs';

export async function rehearseRoastCutover(client) {
  await client.query('BEGIN');
  try {
    const migration=await readFile(safePath('migrations/reassign-holiday-roast-blocks.sql'),'utf8');
    await client.query(transactionBody(migration));
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('booking-capacity',0))");
    const {rows:[{day}]}=await client.query(`SELECT d.day::date::text AS day
      FROM generate_series(current_date+3650,current_date+3680,interval '1 day') AS d(day)
      WHERE NOT EXISTS(SELECT 1 FROM public.roast_schedule_date r WHERE r.day=d.day::date)
        AND NOT EXISTS(SELECT 1 FROM public.order_capacity_allocation a WHERE a.pickup_day=d.day::date)
      ORDER BY d.day LIMIT 1`);
    await client.query('INSERT INTO public.roast_schedule_date(day) VALUES($1)',[day]);
    await client.query('INSERT INTO mtl_operations.roast_schedule_snapshot VALUES($1,ARRAY[540,660,780,930,1080,1260])',[day]);
    const group=randomUUID(), product=randomUUID();
    await client.query(`INSERT INTO public.capacity_group(id,code,name,capacity_per_block,created_at,updated_at,updated_by)
      VALUES($1,$2,'Roast cutover rehearsal',1,now(),now(),'test')`,[group,'CUTOVER_'+group.replaceAll('-','').toUpperCase()]);
    await client.query(`INSERT INTO public.product(id,name,price_cents,is_active,capacity_group_id,revision,created_at)
      VALUES($1,'Roast cutover rehearsal',100,true,$2,0,now())`,[product,group]);
    const orderIds=[];
    const expectedBlocks=[960,960,1110,1260];
    // Each original slot has one place. Two orders need 4 PM after cutover.
    for(const [saved,pickup] of [[930,'17:00'],[1080,'18:00'],[780,'19:00'],[1260,'21:30']]) {
      const order=randomUUID();
      orderIds.push(order);
      await client.query(`INSERT INTO public.customer_order(id,scheduled_for,subtotal_cents,item_count,booking_managed,created_at,updated_at)
        VALUES($1,(($2::date+$3::time) AT TIME ZONE 'America/Toronto'),100,1,true,now(),now())`,[order,day,pickup]);
      await client.query(`INSERT INTO public.order_item(id,order_id,product_id,product_name,capacity_group_id,
        capacity_group_name_snapshot,catalog_unit_price_cents,unit_price_cents,quantity,created_at)
        VALUES($1,$2,$3,'Rehearsal product',$4,'Roast cutover rehearsal',100,100,1,now())`,[randomUUID(),order,product,group]);
      await client.query(`INSERT INTO public.order_capacity_allocation(id,order_id,pickup_day,group_id,block_minute,quantity)
        VALUES($1,$2,$3,$4,$5,1)`,[randomUUID(),order,day,group,saved]);
    }
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    const {rows:[{fingerprint}]}=await client.query(`SELECT encode(sha256(convert_to(string_agg(
      concat_ws('|',a.id,a.order_id,a.group_id,a.pickup_day::text,a.block_minute,a.quantity,
        extract(epoch FROM o.scheduled_for),o.status),E'\n' ORDER BY a.id),'UTF8')),'hex') AS fingerprint
      FROM public.order_capacity_allocation a JOIN public.customer_order o ON o.id=a.order_id
      WHERE a.pickup_day=$1 AND a.group_id=$2 AND a.block_minute<>1260`,[day,group]);
    const state=async()=>(await client.query(`SELECT a.id,a.order_id,a.group_id,a.block_minute,a.quantity,o.scheduled_for,o.revision
      FROM public.order_capacity_allocation a JOIN public.customer_order o ON o.id=a.order_id
      WHERE a.group_id=$1 ORDER BY array_position($2::uuid[],a.order_id)`,[group,orderIds])).rows;
    const move=hash=>client.query('SELECT pg_temp.reassign_holiday_roast_blocks(ARRAY[$1::date],3,$2) AS moved',[day,hash]);
    const before=await state();
    for(const [hash,error] of [['unreviewed',/reviewed roast assignments or pickup times/i],[fingerprint,/exceed capacity/i]]) {
      await client.query('SAVEPOINT expected_failure');
      await assert.rejects(move(hash),error);
      await client.query('ROLLBACK TO SAVEPOINT expected_failure');
      await client.query('RELEASE SAVEPOINT expected_failure');
      assert.deepEqual(await state(),before);
    }
    await client.query('UPDATE public.capacity_group SET revision=revision+1,capacity_per_block=2 WHERE id=$1',[group]);
    assert.equal((await move(fingerprint)).rows[0].moved,3);
    assert.deepEqual(await state(),before.map((row,index)=>({...row,block_minute:expectedBlocks[index],revision:index<3?1:0})));
    const {rows:[{audit,contexts,blocks}]}=await client.query(`SELECT
      (SELECT count(*)::int FROM public.order_audit_event WHERE order_id=ANY($1) AND actor_uid='system:migration-026-roast-blocks') AS audit,
      (SELECT count(*)::int FROM public.native_order_edit_context WHERE order_id=ANY($1)) AS contexts,
      public.effective_roast_blocks(ARRAY[660,780,930,1080],$2) AS blocks`,[orderIds,day]);
    assert.deepEqual({audit,contexts,blocks},{audit:3,contexts:0,blocks:[540,660,810,960,1110,1260]});
    await client.query('SAVEPOINT expected_failure');
    await assert.rejects(client.query('UPDATE public.order_capacity_allocation SET block_minute=540 WHERE id=$1',[before[0].id]),
      /ALLOCATION_AWARE_EDIT_REQUIRED/);
    await client.query('ROLLBACK TO SAVEPOINT expected_failure');
  } finally {
    await client.query('ROLLBACK');
  }
}
