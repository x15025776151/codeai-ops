export function createOrder(request) {
  const order = request.order;
  return { customerId: order.customer.customerId };
}
