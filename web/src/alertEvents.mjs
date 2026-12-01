// Original-label transitions only; no model predictions.
export function collectAlerts(prev, packet, now = Date.now()) {
  const fresh = prev.session !== packet.session_id;
  const rows = packet.samples.filter(r => fresh || r.row_no > prev.row);
  let labels = fresh ? null : prev.labels;
  const gap = !fresh && rows.length > 0 && rows[0].row_no > prev.row + 1;
  if (gap) labels = null;
  const events = [];
  for (const r of rows) {
    r.stands.forEach((s,i) => {
      if (s.anomaly_label === true && labels?.[i] !== true) {
        const uncertain = labels === null && r.row_no > 1;
        events.push({id:`${packet.session_id}:${r.row_no}:${s.id}`,dataset:packet.dataset_id,row:r.row_no,stand:s.id,time:`D${packet.dataset_id} · Row ${r.row_no}`,detectedAt:now,type:uncertain?'원본 이상 라벨 확인':'원본 이상 라벨 감지',desc:uncertain?'조회 시작 시 이미 이상 상태 · 최초 발생 위치 미확인':'원본 라벨 변화 · 모델 경보 아님',level:'warning'});
      }
    });
    labels = r.stands.map(s=>s.anomaly_label===true);
  }
  const current = packet.stands.map(s=>s.anomaly_label===true);
  // At initial login only surface currently active alarms, not every old transition.
  const popup = fresh ? events.filter((e,i)=>current[Number(e.stand.slice(1))-1] && !events.slice(i+1).some(t=>t.stand===e.stand)) : events;
  const test = packet.fault_test;
  if (test && (fresh || prev.testId !== test.id)) {
    const event = {id:`test:${test.id}`, dataset:test.dataset,row:test.row,stand:test.stand,time:`D${test.dataset} · Row ${test.row}`,detectedAt:now,type:'[TEST] 모의 이상 발생',desc:'서버 모의 경보 · 원본 라벨 및 모델 판정과 별개',level:'warning',is_test:true};
    events.push(event);
    if (popup !== events) popup.push(event);
  }
  return {fresh, gap, events, popup, next:{session:packet.session_id,row:packet.row_no,labels:current,testId:test?.id??null}};
}
