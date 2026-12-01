function qmsReceiptCalibrationFields(React, customization, update) {
  const fields=[['printableWidthMm','Printable width (mm; 0 = automatic)',0,76,1],['horizontalOffsetMm','Horizontal adjustment (mm; negative = left)',-4,4,0.5],['organizationFontSize','Organization name size (px)',10,30,1],['metadataFontSize','Date and details size (px)',8,18,1]];
  return React.createElement('div',{style:{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(180px,1fr))',gap:12,marginTop:16}},
    ...fields.map(([key,label,min,max,step])=>React.createElement('label',{key,style:{display:'block',fontSize:12,fontWeight:600}},label,
      React.createElement('input',{type:'number',min,max,step,value:customization[key]===undefined?({organizationFontSize:16,metadataFontSize:10}[key]||0):customization[key],
        onChange:e=>update(key,Number(e.target.value)),style:{display:'block',width:'100%',padding:8,border:'1px solid #cbd5e1',borderRadius:6,marginTop:6}}))),
    React.createElement('p',{style:{gridColumn:'1 / -1',fontSize:12,color:'#475569'}},'Automatic printable width: 72 mm on 80 mm paper, 48 mm on 58 mm paper. Use the hardware test print to calibrate centering.'));
}

export {qmsReceiptCalibrationFields};
