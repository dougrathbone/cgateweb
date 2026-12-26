// @ts-check
'use strict';

const { isMainThread, parentPort, workerData } = require('worker_threads');
const { resolveSetting } = require('./config/schema');

const REQUIRED_TABLES = ['_group', 'application', 'network', 'tagged_entity'];
const DEFAULT_MAX_SQLITE_ROWS = resolveSetting({}, 'labelImportSqliteMaxRows');

let _sqlJsPromise = null;

function getSqlJs() {
    if (!_sqlJsPromise) {
        const initSqlJs = require('sql.js');
        _sqlJsPromise = initSqlJs({ locateFile: (f) => require.resolve(`sql.js/dist/${f}`) })
            .catch((err) => {
                _sqlJsPromise = null;
                throw err;
            });
    }
    return _sqlJsPromise;
}

/**
 * Extract group labels from a C-Bus Toolkit SQLite project database buffer.
 * Rejects databases where any expected table is missing or is a VIEW/virtual
 * table (blocking recursive-CTE DoS views) and caps the returned row count.
 *
 * @param {Uint8Array|Buffer} bytes
 * @param {{ networkFilter?: string|null, groupTerminator?: string, maxRows?: number }} [options]
 * @returns {Promise<{ labels: Object<string, string>, networks: Array<{ address: string, name: null }>, stats: { groupCount: number, labelCount: number, networkCount: number }, source: string }>}
 */
async function extractSqliteLabels(bytes, options = {}) {
    const SQL = await getSqlJs();
    const networkFilter = (options.networkFilter !== null && options.networkFilter !== undefined)
        ? String(options.networkFilter)
        : null;
    const groupTerminator = options.groupTerminator !== undefined ? String(options.groupTerminator) : '255';
    const maxRows = Number.isFinite(options.maxRows) && options.maxRows > 0
        ? Math.floor(options.maxRows)
        : DEFAULT_MAX_SQLITE_ROWS;

    let db;
    try {
        db = new SQL.Database(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));

        // Require all four schema objects to be real tables — never VIEWs
        // (a crafted VIEW backed by an infinite WITH RECURSIVE CTE would
        // otherwise spin indefinitely inside sql.js WASM).
        const schemaRes = db.exec(`
            SELECT name, type
            FROM sqlite_master
            WHERE name IN ('_group', 'application', 'network', 'tagged_entity')
        `);
        const tableTypes = new Map();
        if (schemaRes.length > 0) {
            const cols = schemaRes[0].columns;
            const nameIdx = cols.indexOf('name');
            const typeIdx = cols.indexOf('type');
            for (const row of schemaRes[0].values) {
                tableTypes.set(String(row[nameIdx]), String(row[typeIdx]));
            }
        }
        for (const tableName of REQUIRED_TABLES) {
            const kind = tableTypes.get(tableName);
            if (!kind) {
                throw new Error(`Invalid C-Bus Toolkit SQLite database: missing required table "${tableName}"`);
            }
            if (kind !== 'table') {
                throw new Error(`Invalid C-Bus Toolkit SQLite database: "${tableName}" must be a table, got "${kind}"`);
            }
        }

        const res = db.exec(`
            SELECT n_te.address AS net, a_te.address AS app, g_te.address AS grp, g_te.tag_name AS label
            FROM _group g
            JOIN application a ON g.application_id = a.id
            JOIN network n ON a.network_id = n.id
            JOIN tagged_entity g_te ON g.tagged_entity_id = g_te.id
            JOIN tagged_entity a_te ON a.tagged_entity_id = a_te.id
            JOIN tagged_entity n_te ON n.tagged_entity_id = n_te.id
            WHERE g_te.tag_name IS NOT NULL AND g_te.address IS NOT NULL
                AND g_te.address <> '${groupTerminator.replace(/'/g, "''")}'
            LIMIT ${maxRows + 1}
        `);

        /** @type {Object<string, string>} */
        const labels = {};
        /** @type {Map<string, { address: string, name: null }>} */
        const networks = new Map();
        let groupCount = 0;
        let labelCount = 0;

        if (res.length > 0) {
            if (res[0].values.length > maxRows) {
                throw new Error(`SQLite project database exceeds maximum of ${maxRows} rows`);
            }
            const cols = res[0].columns;
            const ci = (name) => cols.indexOf(name);
            for (const row of res[0].values) {
                const net = String(row[ci('net')]);
                const app = String(row[ci('app')]);
                const grp = String(row[ci('grp')]);
                const label = row[ci('label')];
                if (networkFilter && net !== networkFilter) continue;
                groupCount++;
                if (label !== null && label !== undefined && String(label).trim() !== '') {
                    labels[`${net}/${app}/${grp}`] = String(label);
                    labelCount++;
                }
                if (!networks.has(net)) networks.set(net, { address: net, name: null });
            }
        }

        return {
            labels,
            networks: [...networks.values()],
            stats: { groupCount, labelCount, networkCount: networks.size },
            source: ''
        };
    } finally {
        if (db) db.close();
    }
}

if (!isMainThread && parentPort) {
    const port = parentPort;
    extractSqliteLabels(workerData.bytes, {
        networkFilter: workerData.networkFilter,
        groupTerminator: workerData.groupTerminator,
        maxRows: workerData.maxRows
    })
        .then((result) => port.postMessage({ ok: true, result }))
        .catch((err) => port.postMessage({ ok: false, message: err && err.message ? err.message : String(err) }));
}

module.exports = {
    DEFAULT_MAX_SQLITE_ROWS,
    REQUIRED_TABLES,
    extractSqliteLabels
};
