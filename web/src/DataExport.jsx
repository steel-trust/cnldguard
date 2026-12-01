import React, {useState} from 'react';
import {Download} from 'lucide-react';
import {apiFetch} from './authClient.js';
import './dataExport.css';
export default function DataExport({isAdmin,dataset,rowNo}) {
 const [d,D]=useState(dataset||1), [s,S]=useState(4),[a,A]=useState(1),[b,B]=useState(Math.max(100,rowNo||0)),[items,I]=useState(['raw','analysis','alarms','maintenance']),[test,T]=useState(false),[busy,Q]=useState(false),[msg,M]=useState('');
 const choices=[['raw','원본 공정 데이터'],['analysis','과거 데이터 분석 및 통계'],['alarms','경보 이력'],['maintenance','정비 이력'],...(isAdmin?[['health','시스템 상태 진단']]:[])];
 const valid=items.length>0&&Number.isSafeInteger(+a)&&Number.isSafeInteger(+b)&&+a>=1&&+b>=+a&&+b-+a+1<=20000;
 async function download(){Q(true);M('');try{
  const res=await apiFetch('/api/export/xlsx',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({dataset_id:+d,stand:+s,start:+a,end:+b,items,include_test:isAdmin&&test})});
  if(!res.ok)throw new Error('다운로드 실패 (HTTP '+res.status+')');
  const blob=await res.blob();const file=new File([blob],'SteelTrust_Report.xlsx',{type:blob.type});
  if(navigator.canShare?.({files:[file]})){try{await navigator.share({files:[file]});M('파일 공유 완료');return;}catch(e){if(e.name==='AbortError'){M('공유 취소');return;}}}
  const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=file.name;document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);M('다운로드 요청 완료. 기기의 다운로드 폴더를 확인하세요. Android 앱에서 저장되지 않으면 모바일 Chrome에서 접속하여 다운로드하세요.');
 }catch(e){M(e.message);}finally{Q(false);}}
 return <div className="cg-page-stack"><section className="panel cg-block"><span className="eyebrow">DATA EXPORT CENTER</span><h2>데이터 내보내기</h2><p className="cg-muted">조회 범위에 해당하는 원본 데이터와 이력을 Excel 파일로 저장합니다. 실시간 재생에는 영향을 주지 않습니다.</p><div className="export-grid"><label><span className="st-field-caption">데이터셋</span><select value={d} onChange={e=>D(e.target.value)}>{[1,2,3,4,5,6].map(n=><option key={n} value={n}>Dataset {n}</option>)}</select></label><label><span className="st-field-caption">스탠드</span><select value={s} onChange={e=>S(e.target.value)}>{[1,2,3,4,5].map(n=><option key={n} value={n}>S{n}</option>)}</select></label><label><span className="st-field-caption">시작 Row</span><input type="number" min="1" value={a} onChange={e=>A(e.target.value)}/></label><label><span className="st-field-caption">종료 Row</span><input type="number" min="1" value={b} onChange={e=>B(e.target.value)}/></label></div><div className="export-options">{choices.map(([k,l])=><label key={k}><input type="checkbox" checked={items.includes(k)} onChange={e=>I(old=>e.target.checked?[...old,k]:old.filter(x=>x!==k))}/>{l}</label>)}{isAdmin&&<label><input type="checkbox" checked={test} onChange={e=>T(e.target.checked)}/>TEST 경보 및 정비 기록 포함</label>}</div><p className="disclaimer">최대 20,000행 범위. 경보·정비 이력도 동일 범위로 제한하며 각 시트 최신 20,000건까지 제공합니다. 삭제된 TEST는 제외합니다. 시스템 진단은 현재 서버 상태입니다.</p><button className="btn primary" disabled={busy||!valid} onClick={download}><Download size={17}/>{busy?'엑셀 생성 중…':'엑셀 다운로드'}</button><p role="status">{msg}</p></section></div>;
}
