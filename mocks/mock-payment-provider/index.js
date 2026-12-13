const express = require('express');
const app = express();
app.use(express.json());

const demoPayments = [{
  paymentId: 'PAY-0003', enrollmentId: 'ENR-DEMO03', referenceNumber: 'REF-0003',
  amount: 12500.00, paymentDate: '2026-11-28', paymentStatus: 'VERIFIED'
}];
const submittedPayments = [];

app.get('/health', (_, res) => res.json({ status: 'UP', service: 'mock-payment-provider' }));
app.get('/payments', (_, res) => res.json({ payments: [...demoPayments, ...submittedPayments] }));

// Simulates an external provider posting a payment. Accounting still has to verify it.
app.post('/payments', (req, res) => {
  const { enrollmentId, referenceNumber, amount, paymentDate } = req.body || {};
  if (typeof enrollmentId !== 'string' || !enrollmentId.startsWith('ENR-') ||
      typeof referenceNumber !== 'string' || !referenceNumber.trim() ||
      !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
    return res.status(400).json({ error: 'INVALID_PAYMENT_POSTING', message: 'enrollmentId, referenceNumber, and a positive amount are required' });
  }
  const record = {
    paymentId: `EXT-${Date.now()}`,
    enrollmentId,
    referenceNumber: referenceNumber.trim(),
    amount: Number(amount),
    paymentDate: paymentDate || new Date().toISOString().slice(0, 10),
    paymentStatus: 'FOR_REVIEW'
  };
  const index = submittedPayments.findIndex(p => p.enrollmentId === enrollmentId);
  if (index >= 0) submittedPayments[index] = record;
  else submittedPayments.push(record);
  res.status(201).json({ message: 'Payment posting received; accounting review is still required', payment: record });
});

app.listen(4001, () => console.log('Mock Payment Provider listening on 4001'));
