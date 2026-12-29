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
  { identityRef: 'fixture:S010', username: 'S010', enabled: 1 },
  { identityRef: 'fixture:S008', username: 'S008', enabled: 0 },
  { identityRef: 'fixture:unmapped', username: 'MISSING', enabled: 1 },
];

const lines = [
  '-- Disposable synthetic fixtures for KAN-46 authentication & session tests',
  "INSERT IGNORE INTO stores (store_id, store_name, time_zone) VALUES ('A', 'Store A (Synthetic)', 'Europe/London'), ('B', 'Store B (Synthetic)', 'Europe/London');",
  "INSERT IGNORE INTO staff (staff_id, identity_ref, display_name) VALUES ('S001', 'fixture:S001', 'Synthetic Multi-Role'), ('S010', 'fixture:S010', 'Synthetic No-Grant'), ('S008', 'fixture:S008', 'Synthetic Disabled');",
  "INSERT IGNORE INTO staff_assignments (assignment_id, staff_id, store_id, role, active_from, active_until) VALUES ('A1', 'S001', 'A', 'counter', '2025-01-01 00:00:00', NULL), ('A2', 'S001', 'A', 'inventory', '2025-01-01 00:00:00', NULL), ('A3', 'S001', 'B', 'manager', '2025-01-01 00:00:00', NULL);",
  "INSERT IGNORE INTO organisation_grants (grant_id, staff_id, active_from, active_until) VALUES ('G1', 'S001', '2025-01-01 00:00:00', NULL);",
];

for (const acct of accounts) {
  const hash = hashIdentityV3(password);
  const stamp = randomBytes(16).toString('hex');
  lines.push(
    `INSERT INTO staff_accounts (identity_ref, normalized_user_name, password_hash, security_stamp, enabled) VALUES (${sqlLiteral(acct.identityRef)}, ${sqlLiteral(acct.username)}, ${sqlLiteral(hash)}, ${sqlLiteral(stamp)}, ${acct.enabled}) ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), security_stamp = VALUES(security_stamp), enabled = VALUES(enabled);`,
  );
}

process.stdout.write(`${lines.join('\n')}\n`);
