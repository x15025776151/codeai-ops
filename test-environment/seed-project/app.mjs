import http from 'node:http';
import { requirePaymentSigningKey } from './src/config/paymentKey.mjs';
import { createOrder } from './src/orders/orderService.mjs';

http.createServer((request, response) => {
  try {
    if (request.url?.startsWith('/api/payments')) requirePaymentSigningKey();
    if (request.url === '/api/orders/fail') createOrder({ order: {} });
    response.statusCode = 200;
  } catch (error) {
    response.statusCode = 500;
    response.end(JSON.stringify({ error: error.message }));
  }
}).listen(8080);
