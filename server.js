// server.js - Pesapal Payment Backend for Azura Runway
// Install dependencies: npm install express cors dotenv axios oauth-1.0a crypto-js

const express = require('express');
const cors = require('cors');
const axios = require('axios');
const OAuth = require('oauth-1.0a');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ============================================
// PESAPAL CONFIGURATION
// ============================================

const PESAPAL_CONFIG = {
  // Use sandbox for testing, production for live
  mode: process.env.PESAPAL_MODE || 'sandbox', // 'sandbox' or 'production'
  consumer_key: process.env.PESAPAL_CONSUMER_KEY || 'YOUR_CONSUMER_KEY',
  consumer_secret: process.env.PESAPAL_CONSUMER_SECRET || 'YOUR_CONSUMER_SECRET',
  callback_url: process.env.CALLBACK_URL || 'http://localhost:3000/payment-callback',
  ipn_url: process.env.IPN_URL || 'http://localhost:3000/pesapal-ipn'
};

// Pesapal URLs
const PESAPAL_URLS = {
  sandbox: {
    iframe: 'https://demo.pesapal.com/API/PostPesapalDirectOrderV4',
    query: 'https://demo.pesapal.com/API/QueryPaymentStatus'
  },
  production: {
    iframe: 'https://www.pesapal.com/API/PostPesapalDirectOrderV4',
    query: 'https://www.pesapal.com/API/QueryPaymentStatus'
  }
};

const CURRENT_URLS = PESAPAL_URLS[PESAPAL_CONFIG.mode];

// ============================================
// OAUTH HELPER
// ============================================

const oauth = OAuth({
  consumer: {
    key: PESAPAL_CONFIG.consumer_key,
    secret: PESAPAL_CONFIG.consumer_secret
  },
  signature_method: 'HMAC-SHA1',
  hash_function(base_string, key) {
    return crypto
      .createHmac('sha1', key)
      .update(base_string)
      .digest('base64');
  }
});

// ============================================
// DATABASE (Simple JSON file for demo)
// In production, use PostgreSQL, MySQL, MongoDB, etc.
// ============================================

const fs = require('fs');
const DB_FILE = './orders.json';

function getOrders() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify([]));
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function saveOrder(order) {
  const orders = getOrders();
  orders.push(order);
  fs.writeFileSync(DB_FILE, JSON.stringify(orders, null, 2));
  return order;
}

function updateOrderStatus(orderId, status, transactionId = null) {
  const orders = getOrders();
  const orderIndex = orders.findIndex(o => o.orderId === orderId);
  if (orderIndex !== -1) {
    orders[orderIndex].status = status;
    if (transactionId) {
      orders[orderIndex].transactionId = transactionId;
    }
    orders[orderIndex].updatedAt = new Date().toISOString();
    fs.writeFileSync(DB_FILE, JSON.stringify(orders, null, 2));
    return orders[orderIndex];
  }
  return null;
}

// ============================================
// PESAPAL FUNCTIONS
// ============================================

function generatePesapalXML(orderData) {
  const { orderId, amount, description, firstName, lastName, email, phone } = orderData;
  
  return `<?xml version="1.0" encoding="utf-8"?>
<PesapalDirectOrderInfo 
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:xsd="http://www.w3.org/2001/XMLSchema"
  Amount="${amount}"
  Description="${description}"
  Type="MERCHANT"
  Reference="${orderId}"
  FirstName="${firstName}"
  LastName="${lastName}"
  Email="${email}"
  PhoneNumber="${phone}"
  xmlns="http://www.pesapal.com" />`;
}

function generatePesapalURL(pesapalXML, callback) {
  const request_data = {
    url: CURRENT_URLS.iframe,
    method: 'POST',
    data: {
      oauth_callback: callback,
      pesapal_request_data: pesapalXML
    }
  };

  const authHeader = oauth.toHeader(oauth.authorize(request_data));
  
  const params = new URLSearchParams({
    oauth_callback: callback,
    pesapal_request_data: pesapalXML,
    ...parseAuthHeader(authHeader.Authorization)
  });

  return `${CURRENT_URLS.iframe}?${params.toString()}`;
}

function parseAuthHeader(authHeader) {
  const parts = {};
  const matches = authHeader.match(/OAuth (.*)/);
  if (matches) {
    matches[1].split(',').forEach(part => {
      const [key, value] = part.trim().split('=');
      parts[key] = value.replace(/"/g, '');
    });
  }
  return parts;
}

async function queryPaymentStatus(merchantReference, transactionTrackingId) {
  const request_data = {
    url: CURRENT_URLS.query,
    method: 'POST',
    data: {
      pesapal_merchant_reference: merchantReference,
      pesapal_transaction_tracking_id: transactionTrackingId
    }
  };

  const authHeader = oauth.toHeader(oauth.authorize(request_data));
  const params = new URLSearchParams({
    pesapal_merchant_reference: merchantReference,
    pesapal_transaction_tracking_id: transactionTrackingId,
    ...parseAuthHeader(authHeader.Authorization)
  });

  try {
    const response = await axios.post(`${CURRENT_URLS.query}?${params.toString()}`);
    // Response format: pesapal_response_data=<reference>,<tracking_id>,<status>,<merchant_ref>
    const data = response.data.split(',');
    return {
      reference: data[0],
      trackingId: data[1],
      status: data[2],
      merchantRef: data[3]
    };
  } catch (error) {
    console.error('Error querying payment status:', error);
    return null;
  }
}

// ============================================
// API ENDPOINTS
// ============================================

// Health check
app.get('/', (req, res) => {
  res.json({ 
    message: 'Azura Runway Payment Server',
    mode: PESAPAL_CONFIG.mode,
    status: 'running'
  });
});

// Initiate payment
app.post('/api/initiate-payment', async (req, res) => {
  try {
    const { 
      amount, 
      email, 
      phone, 
      fullName, 
      address,
      city,
      country,
      items 
    } = req.body;

    // Validate required fields
    if (!amount || !email || !phone || !fullName) {
      return res.status(400).json({ 
        success: false, 
        message: 'Missing required fields' 
      });
    }

    // Generate unique order ID
    const orderId = 'AZR-' + Date.now();
    
    // Split full name
    const nameParts = fullName.trim().split(' ');
    const firstName = nameParts[0];
    const lastName = nameParts.slice(1).join(' ') || 'Customer';

    // Create order in database
    const order = {
      orderId,
      amount,
      email,
      phone,
      firstName,
      lastName,
      address,
      city,
      country,
      items,
      status: 'pending',
      createdAt: new Date().toISOString()
    };
    
    saveOrder(order);

    // Generate Pesapal XML
    const pesapalXML = generatePesapalXML({
      orderId,
      amount,
      description: `Azura Runway Order ${orderId}`,
      firstName,
      lastName,
      email,
      phone
    });

    // Generate Pesapal payment URL
    const paymentUrl = generatePesapalURL(pesapalXML, PESAPAL_CONFIG.callback_url);

    res.json({
      success: true,
      orderId,
      paymentUrl,
      message: 'Payment initiated successfully'
    });

  } catch (error) {
    console.error('Payment initiation error:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Internal server error',
      error: error.message 
    });
  }
});

// Payment callback (customer redirected here after payment)
app.get('/payment-callback', async (req, res) => {
  try {
    const { 
      pesapal_merchant_reference, 
      pesapal_transaction_tracking_id 
    } = req.query;

    if (!pesapal_merchant_reference || !pesapal_transaction_tracking_id) {
      return res.redirect('/payment-error.html?error=missing_params');
    }

    // Query payment status from Pesapal
    const paymentStatus = await queryPaymentStatus(
      pesapal_merchant_reference,
      pesapal_transaction_tracking_id
    );

    if (paymentStatus && paymentStatus.status === 'COMPLETED') {
      // Update order status
      updateOrderStatus(
        pesapal_merchant_reference, 
        'completed',
        pesapal_transaction_tracking_id
      );

      // TODO: Send confirmation email to customer
      // TODO: Send notification to admin

      // Redirect to success page
      res.redirect(`/payment-success.html?order=${pesapal_merchant_reference}`);
    } else if (paymentStatus && paymentStatus.status === 'FAILED') {
      updateOrderStatus(pesapal_merchant_reference, 'failed');
      res.redirect('/payment-failed.html');
    } else {
      updateOrderStatus(pesapal_merchant_reference, 'pending');
      res.redirect('/payment-pending.html');
    }

  } catch (error) {
    console.error('Callback error:', error);
    res.redirect('/payment-error.html');
  }
});

// IPN endpoint (Pesapal sends payment status updates here)
app.post('/pesapal-ipn', async (req, res) => {
  try {
    const { 
      pesapal_notification_type,
      pesapal_merchant_reference,
      pesapal_transaction_tracking_id 
    } = req.body;

    console.log('IPN Received:', req.body);

    if (pesapal_notification_type === 'CHANGE' && pesapal_merchant_reference) {
      // Query current payment status
      const paymentStatus = await queryPaymentStatus(
        pesapal_merchant_reference,
        pesapal_transaction_tracking_id
      );

      if (paymentStatus) {
        // Update order in database
        const status = paymentStatus.status.toLowerCase();
        updateOrderStatus(
          pesapal_merchant_reference,
          status,
          pesapal_transaction_tracking_id
        );

        console.log(`Order ${pesapal_merchant_reference} updated to ${status}`);

        // TODO: Send email notification based on status
      }
    }

    // Acknowledge receipt to Pesapal
    res.send(`pesapal_notification_type=${pesapal_notification_type}&pesapal_merchant_reference=${pesapal_merchant_reference}&pesapal_transaction_tracking_id=${pesapal_transaction_tracking_id}`);

  } catch (error) {
    console.error('IPN error:', error);
    res.status(500).send('Error processing IPN');
  }
});

// Get order status
app.get('/api/order-status/:orderId', (req, res) => {
  const orders = getOrders();
  const order = orders.find(o => o.orderId === req.params.orderId);
  
  if (order) {
    res.json({ success: true, order });
  } else {
    res.status(404).json({ success: false, message: 'Order not found' });
  }
});

// Get all orders (admin endpoint - should be protected with auth)
app.get('/api/orders', (req, res) => {
  const orders = getOrders();
  res.json({ success: true, orders });
});

// ============================================
// START SERVER
// ============================================

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`
╔════════════════════════════════════════════════════════════╗
║                                                            ║
║    🎉  Azura Runway Payment Server Started  🎉            ║
║                                                            ║
║    Server running on: http://localhost:${PORT}            ║
║    Mode: ${PESAPAL_CONFIG.mode.toUpperCase()}                                        ║
║                                                            ║
║    Endpoints:                                              ║
║    - POST /api/initiate-payment                           ║
║    - GET  /payment-callback                               ║
║    - POST /pesapal-ipn                                    ║
║    - GET  /api/order-status/:orderId                      ║
║                                                            ║
╚════════════════════════════════════════════════════════════╝
  `);
  
  if (PESAPAL_CONFIG.consumer_key === 'YOUR_CONSUMER_KEY') {
    console.warn('\n⚠️  WARNING: Using default API keys!');
    console.warn('   Please update your .env file with real Pesapal credentials\n');
  }
});
