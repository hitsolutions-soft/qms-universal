import TicketRegister from './TicketRegister';
import React from 'react';
import CounterControl from './CounterControl';

const QueueControl = (props) => {
  return <><div style={{padding:8}}><TicketRegister /></div><CounterControl standalone={false} {...props} /></>;
};

export default QueueControl;