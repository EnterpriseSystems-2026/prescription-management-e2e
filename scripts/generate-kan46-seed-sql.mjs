import { pbkdf2Sync, randomBytes } from 'node:crypto';

/**
 * Generates an ASP.NET Core Identity v3 PBKDF2-HMAC-SHA512 password hash
 * matching Microsoft.AspNetCore.Identity.PasswordHasher<TUser>.
 */
function hashIdentityV3(password) {
  const iterations = 100_000;
  const salt = randomBytes(16);
  const subkey = pbkdf2Sync(password, salt, iterations, 32, 'sha512');

  const output = Buffer.alloc(13 + salt.length + subkey.length);
  output.writeUInt8(0x01, 0); // Identity v3 format marker
  output.writeUInt32BE(2, 1); // KeyDerivationPrf.HMACSHA512 = 2
  output.writeUInt32BE(iterations, 5);
  output.writeUInt32BE(salt.length, 9);
  salt.copy(output, 13);
  subkey.copy(output, 13 + salt.length);

  return output.toString('base64');
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

const password = process.env.PMS_TEST_PASSWORD;
if (!password || password.length < 8) {
  console.error('PMS_TEST_PASSWORD must be set (at least 8 characters) to generate disposable seed SQL.');
  process.exit(1);
}

const accounts = [
  { identityRef: 'fixture:S001', username: 'S001', enabled: 1 },
  { identityRef: 'fixture:S004', username: 'S004', enabled: 1 },
  { identityRef: 'fixture:S005', username: 'S005', enabled: 1 },
  { identityRef: 'fixture:S006', username: 'S006', enabled: 1 },
  { identityRef: 'fixture:S008', username: 'S008', enabled: 0 },
  { identityRef: 'fixture:S009', username: 'S009', enabled: 1 },
  { identityRef: 'fixture:S010', username: 'S010', enabled: 1 },
  { identityRef: 'fixture:S011', username: 'S011', enabled: 1 },
  { identityRef: 'fixture:S012', username: 'S012', enabled: 1 },
  { identityRef: 'fixture:S013', username: 'S013', enabled: 1 },
  { identityRef: 'fixture:S014', username: 'S014', enabled: 1 },
  { identityRef: 'fixture:S015', username: 'S015', enabled: 1 },
  { identityRef: 'fixture:S016', username: 'S016', enabled: 1 },
  { identityRef: 'fixture:S017', username: 'S017', enabled: 1 },
  { identityRef: 'fixture:S018', username: 'S018', enabled: 1 },
  { identityRef: 'fixture:S019', username: 'S019', enabled: 1 },
  { identityRef: 'fixture:S020', username: 'S020', enabled: 1 },
  { identityRef: 'fixture:S021', username: 'S021', enabled: 1 },
  { identityRef: 'fixture:S022', username: 'S022', enabled: 1 },
  { identityRef: 'fixture:S023', username: 'S023', enabled: 1 },
  { identityRef: 'fixture:S024', username: 'S024', enabled: 1 },
  { identityRef: 'fixture:S025', username: 'S025', enabled: 1 },
  { identityRef: 'fixture:unmapped', username: 'MISSING', enabled: 1 },
];

const lines = [
  '-- Disposable synthetic fixtures for KAN-46 through KAN-82',
  "INSERT IGNORE INTO stores (store_id, store_name, time_zone) VALUES ('A', 'Store A (Synthetic)', 'Europe/London'), ('B', 'Store B (Synthetic)', 'Europe/London');",
  "INSERT IGNORE INTO staff (staff_id, identity_ref, display_name) VALUES ('S001', 'fixture:S001', 'Synthetic Multi-Role'), ('S004', 'fixture:S004', 'Synthetic Counter B'), ('S005', 'fixture:S005', 'Synthetic Inventory B'), ('S006', 'fixture:S006', 'Synthetic Manager AB'), ('S008', 'fixture:S008', 'Synthetic Disabled'), ('S009', 'fixture:S009', 'Synthetic Administrator'), ('S010', 'fixture:S010', 'Synthetic No-Grant'), ('S011', 'fixture:S011', 'Synthetic Inventory AB'), ('S012', 'fixture:S012', 'Synthetic Counter RateLimit'), ('S013', 'fixture:S013', 'Synthetic Counter Match'), ('S014', 'fixture:S014', 'Synthetic Counter Recheck'), ('S015', 'fixture:S015', 'Synthetic Counter History'), ('S016', 'fixture:S016', 'Synthetic Counter Verify A'), ('S017', 'fixture:S017', 'Synthetic Counter Edits A'), ('S018', 'fixture:S018', 'Synthetic Counter Supply A'), ('S019', 'fixture:S019', 'Synthetic Counter Guards A'), ('S020', 'fixture:S020', 'Synthetic Admin Audit'), ('S021', 'fixture:S021', 'Synthetic Counter Audit B'), ('S022', 'fixture:S022', 'Synthetic Counter Warn A'), ('S023', 'fixture:S023', 'Synthetic Inventory Warn AB'), ('S024', 'fixture:S024', 'Synthetic Manager Report AB'), ('S025', 'fixture:S025', 'Synthetic Counter Report A');",
  "INSERT IGNORE INTO staff_assignments (assignment_id, staff_id, store_id, role, active_from, active_until) VALUES ('A1', 'S001', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('A2', 'S001', 'A', 'inventory', '2025-01-01 00:00:00', NULL), ('A3', 'S001', 'B', 'manager', '2025-01-01 00:00:00', NULL), ('C4', 'S004', 'B', 'counter', '2025-01-01 00:00:00', NULL), ('I5', 'S005', 'B', 'inventory', '2025-01-01 00:00:00', NULL), ('MA', 'S006', 'A', 'manager', '2025-01-01 00:00:00', NULL), ('MB', 'S006', 'B', 'manager', '2025-01-01 00:00:00', NULL), ('IA', 'S011', 'A', 'inventory', '2025-01-01 00:00:00', NULL), ('IB', 'S011', 'B', 'inventory', '2025-01-01 00:00:00', NULL), ('C12', 'S012', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('C13', 'S013', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('C14', 'S014', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('C15', 'S015', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('C16', 'S016', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('C17', 'S017', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('C18', 'S018', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('C19', 'S019', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('C21', 'S021', 'B', 'counter', '2025-01-01 00:00:00', NULL), ('C22', 'S022', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('I23A', 'S023', 'A', 'inventory', '2025-01-01 00:00:00', NULL), ('I23B', 'S023', 'B', 'inventory', '2025-01-01 00:00:00', NULL), ('M24A', 'S024', 'A', 'manager', '2025-01-01 00:00:00', NULL), ('M24B', 'S024', 'B', 'manager', '2025-01-01 00:00:00', NULL), ('C25', 'S025', 'A', 'counter', '2025-01-01 00:00:00', NULL);",
  "INSERT IGNORE INTO organisation_grants (grant_id, staff_id, active_from, active_until) VALUES ('G1', 'S001', '2025-01-01 00:00:00', NULL), ('ORG', 'S009', '2025-01-01 00:00:00', NULL), ('ORG20', 'S020', '2025-01-01 00:00:00', NULL);",
  "INSERT IGNORE INTO medicines (medicine_id, display_name, dob_check) VALUES ('M101', 'Synthetic Medicine 101', 1), ('M102', 'Synthetic Low-Stock Medicine 102', 0), ('M103', 'Synthetic Expiry-Edge Medicine 103', 0), ('M201', 'Synthetic Supply Medicine 201', 1), ('M202', 'Synthetic Warning Medicine 202', 0), ('M203', 'Synthetic Report Medicine 203', 0);",
  "INSERT IGNORE INTO stock_batches (batch_id, store_id, medicine_id, lot_code, expires_on, on_hand) VALUES ('BA1', 'A', 'M101', 'LOT-A-101', '2028-06-30', 10), ('BB1', 'B', 'M101', 'LOT-B-101', '2028-06-30', 24), ('BA2E', 'A', 'M102', 'LOT-A-102-EXP', '2025-01-01', 5), ('BA2B', 'A', 'M102', 'LOT-A-102-B', '2028-09-01', 5), ('BA2A', 'A', 'M102', 'LOT-A-102-A', '2028-03-01', 4), ('BB2', 'B', 'M102', 'LOT-B-102', '2028-06-30', 11), ('BA3E', 'A', 'M103', 'LOT-A-103-EXP', '2025-06-01', 7), ('BA201', 'A', 'M201', 'LOT-A-201', '2028-06-30', 10), ('BB201', 'B', 'M201', 'LOT-B-201', '2028-06-30', 24), ('BA202', 'A', 'M202', 'LOT-A-202', '2028-06-30', 10), ('BB202', 'B', 'M202', 'LOT-B-202', '2028-06-30', 24), ('BA203', 'A', 'M203', 'LOT-A-203', '2028-06-30', 10);",
  "INSERT IGNORE INTO customers (customer_id, full_name, address, birth_date, registration, allergy_reviewed_at, condition_reviewed_at, history_reviewed_at, identity_version) VALUES ('C001', 'Amara Perera', '10 High Street, Synthetic Town', '1985-04-12', 'active', '2026-12-01 09:00:00', '2026-12-01 09:00:00', '2026-12-01 09:00:00', 1), ('C002', 'Amara Perera', '22 Oak Lane, Synthetic Town', '1992-11-03', 'active', '2026-12-01 09:00:00', NULL, NULL, 1), ('C003', 'Inactive Synthetic', '99 Closed Road, Synthetic Town', '1979-01-20', 'inactive', NULL, NULL, NULL, 1), ('C004', 'Reviewed Empty Customer', '45 Park View, Synthetic Town', '1990-07-15', 'active', '2026-12-01 09:00:00', '2026-12-01 09:00:00', '2026-12-01 09:00:00', 1), ('C005', 'Nadia Perera', '14 River Walk, Synthetic Town', '1988-08-20', 'active', '2026-12-01 09:00:00', '2026-12-01 09:00:00', '2026-12-01 09:00:00', 1), ('C006', 'Kiran Silva', '77 Meadow Close, Synthetic Town', '1991-05-10', 'active', '2026-12-01 09:00:00', '2026-12-01 09:00:00', '2026-12-01 09:00:00', 1);",
  "INSERT IGNORE INTO allergies (allergy_id, customer_id, substance) VALUES ('AL1', 'C001', 'Penicillin');",
  "INSERT IGNORE INTO customer_conditions (condition_id, customer_id, description) VALUES ('CC1', 'C001', 'Mild Asthma');",
  "INSERT IGNORE INTO prior_medications (prior_id, customer_id, medicine_name, source_ref, taken_on) VALUES ('PM1', 'C001', 'Prior Aspirin', 'GP-SYN-1', '2026-10-15'), ('PM2', 'C001', 'Prior Undated Med', 'GP-SYN-2', NULL);",
  "INSERT IGNORE INTO prescription_requests (request_id, customer_id, opened_by, state, revision, opened_at, updated_at) VALUES ('R_COMP_B', 'C001', 'C4', 'completed', 1, '2026-11-20 14:00:00', '2026-11-20 14:30:00'), ('R_REP_A1', 'C006', 'C25', 'completed', 2, '2026-11-10 09:50:00', '2026-11-10 10:00:00'), ('R_REP_A2', 'C006', 'C25', 'completed', 2, '2026-11-15 09:50:00', '2026-11-15 10:00:00'), ('R_REP_B1', 'C006', 'C4', 'completed', 2, '2026-11-15 10:50:00', '2026-11-15 11:00:00');",
  "INSERT IGNORE INTO completions (request_id, receipt_ref, confirmed_by, completed_at) VALUES ('R_COMP_B', 'RCPT-B-001', 'C4', '2026-11-20 14:30:00'), ('R_REP_A1', 'RCPT-REP-A1', 'C25', '2026-11-10 10:00:00'), ('R_REP_A2', 'RCPT-REP-A2', 'C25', '2026-11-15 10:00:00'), ('R_REP_B1', 'RCPT-REP-B1', 'C4', '2026-11-15 11:00:00');",
  "INSERT IGNORE INTO request_items (item_id, request_id, medicine_id, units, usable_after, medicine_name_snapshot) VALUES ('ITEM_B1', 'R_COMP_B', 'M101', 1, 23, 'Synthetic Medicine 101 (Store B)'), ('ITEM_REP_A1', 'R_REP_A1', 'M101', 2, 10, 'Synthetic Medicine 101'), ('ITEM_REP_A2', 'R_REP_A2', 'M102', 3, 9, 'Synthetic Low-Stock Medicine 102'), ('ITEM_REP_B1', 'R_REP_B1', 'M101', 4, 24, 'Synthetic Medicine 101');",
];

for (const acct of accounts) {
  const hash = hashIdentityV3(password);
  const stamp = randomBytes(16).toString('hex');
  lines.push(
    `INSERT INTO staff_accounts (identity_ref, normalized_user_name, password_hash, security_stamp, enabled) VALUES (${sqlLiteral(acct.identityRef)}, ${sqlLiteral(acct.username)}, ${sqlLiteral(hash)}, ${sqlLiteral(stamp)}, ${acct.enabled}) ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), security_stamp = VALUES(security_stamp), enabled = VALUES(enabled);`,
  );
}

process.stdout.write(`${lines.join('\n')}\n`);
