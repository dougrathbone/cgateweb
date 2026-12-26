const CbusProjectParser = require('../src/cbusProjectParser');
const AdmZip = require('adm-zip');

describe('CbusProjectParser', () => {
    let parser;

    beforeEach(() => {
        parser = new CbusProjectParser();
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('parseXML', () => {
        it('should parse CBZ-style XML with Installation > Project > Network > Application > Group', async () => {
            const xml = `<?xml version="1.0"?>
                <Installation>
                    <Project>
                        <Network Address="254" TagName="Home">
                            <Application Address="56" TagName="Lighting">
                                <Group Address="10" TagName="Kitchen Downlights"/>
                                <Group Address="11" TagName="Living Room"/>
                                <Group Address="12" TagName="Bedroom"/>
                            </Application>
                            <Application Address="203" TagName="Enable Control">
                                <Group Address="1" TagName="Garage Door"/>
                            </Application>
                        </Network>
                    </Project>
                </Installation>`;

            const result = await parser.parseXML(xml);

            expect(result.labels).toEqual({
                '254/56/10': 'Kitchen Downlights',
                '254/56/11': 'Living Room',
                '254/56/12': 'Bedroom',
                '254/203/1': 'Garage Door'
            });
            expect(result.stats.networkCount).toBe(1);
            expect(result.stats.groupCount).toBe(4);
            expect(result.stats.labelCount).toBe(4);
            expect(result.networks).toEqual([{ address: '254', name: 'Home' }]);
        });

        it('should parse simpler Network-at-root XML', async () => {
            const xml = `<?xml version="1.0"?>
                <Network Address="254" TagName="Office">
                    <Application Address="56" TagName="Lighting">
                        <Group Address="1" TagName="Reception"/>
                    </Application>
                </Network>`;

            const result = await parser.parseXML(xml);

            expect(result.labels).toEqual({ '254/56/1': 'Reception' });
            expect(result.networks).toEqual([{ address: '254', name: 'Office' }]);
        });

        it('should handle multiple networks', async () => {
            const xml = `<?xml version="1.0"?>
                <Project>
                    <Network Address="254" TagName="Main">
                        <Application Address="56" TagName="Lighting">
                            <Group Address="1" TagName="Light A"/>
                        </Application>
                    </Network>
                    <Network Address="255" TagName="Secondary">
                        <Application Address="56" TagName="Lighting">
                            <Group Address="1" TagName="Light B"/>
                        </Application>
                    </Network>
                </Project>`;

            const result = await parser.parseXML(xml);

            expect(result.labels).toEqual({
                '254/56/1': 'Light A',
                '255/56/1': 'Light B'
            });
            expect(result.stats.networkCount).toBe(2);
        });

        it('should filter by network when option is provided', async () => {
            const xml = `<?xml version="1.0"?>
                <Project>
                    <Network Address="254" TagName="Main">
                        <Application Address="56">
                            <Group Address="1" TagName="Keep"/>
                        </Application>
                    </Network>
                    <Network Address="255" TagName="Other">
                        <Application Address="56">
                            <Group Address="1" TagName="Skip"/>
                        </Application>
                    </Network>
                </Project>`;

            const result = await parser.parseXML(xml, { network: '254' });

            expect(result.labels).toEqual({ '254/56/1': 'Keep' });
            expect(result.stats.networkCount).toBe(1);
        });

        it('should skip groups without a tag name', async () => {
            const xml = `<?xml version="1.0"?>
                <Network Address="254">
                    <Application Address="56">
                        <Group Address="1" TagName="Named"/>
                        <Group Address="2"/>
                    </Application>
                </Network>`;

            const result = await parser.parseXML(xml);

            expect(result.labels).toEqual({ '254/56/1': 'Named' });
            expect(result.stats.groupCount).toBe(2);
            expect(result.stats.labelCount).toBe(1);
        });

        it('should skip group address 255 (Toolkit terminator placeholder, GitHub issue #41)', async () => {
            const xml = `<?xml version="1.0"?>
                <Network Address="254">
                    <Application Address="56" TagName="Lighting">
                        <Group Address="1" TagName="Named"/>
                        <Group Address="255" TagName="&lt;Unused&gt;"/>
                    </Application>
                </Network>`;

            const result = await parser.parseXML(xml);

            expect(result.labels).toEqual({ '254/56/1': 'Named' });
            expect(result.stats.groupCount).toBe(1);
            expect(result.stats.labelCount).toBe(1);
        });

        it('should parse Toolkit export with child-element Address, TagName, and DLT tags (real-world CLIPSAL.xml shape)', async () => {
            // Mirrors the structure of a real user-submitted CLIPSAL.xml (GitHub issue #3):
            // Address and TagName are child elements (not attributes) and groups may include
            // a <TagsDLT> block. Regression test so this common shape keeps working.
            const xml = `<?xml version="1.0" encoding="utf-8"?>
                <Installation>
                    <DBVersion>2.3</DBVersion>
                    <Version>1.0</Version>
                    <Project>
                        <TagName>DOUG</TagName>
                        <Address>DOUG</Address>
                        <Network>
                            <TagName>Steve</TagName>
                            <Address>254</Address>
                            <NetworkNumber>254</NetworkNumber>
                            <Application>
                                <TagName>Lighting</TagName>
                                <Address>56</Address>
                                <Group>
                                    <TagName>Main bed blind Southside</TagName>
                                    <Address>0</Address>
                                    <TagsDLT>
                                        <TagDLT>
                                            <LanguageID>1</LanguageID>
                                            <FlavourID>1</FlavourID>
                                            <TagType>TEXT</TagType>
                                            <TagValue>Southside</TagValue>
                                        </TagDLT>
                                    </TagsDLT>
                                </Group>
                                <Group>
                                    <TagName>Bed 2 Large blind</TagName>
                                    <Address>21</Address>
                                </Group>
                            </Application>
                        </Network>
                    </Project>
                </Installation>`;

            const result = await parser.parseXML(xml);

            expect(result.labels).toEqual({
                '254/56/0': 'Main bed blind Southside',
                '254/56/21': 'Bed 2 Large blind'
            });
            expect(result.networks).toEqual([{ address: '254', name: 'Steve' }]);
            expect(result.stats.networkCount).toBe(1);
            expect(result.stats.groupCount).toBe(2);
            expect(result.stats.labelCount).toBe(2);
        });

        it('should handle empty XML gracefully', async () => {
            const xml = `<?xml version="1.0"?><Root/>`;
            const result = await parser.parseXML(xml);
            expect(result.labels).toEqual({});
            expect(result.stats.groupCount).toBe(0);
        });

        it('should reject invalid XML', async () => {
            await expect(parser.parseXML('not xml at all <<<'))
                .rejects.toThrow('XML parse error');
        });

        it.each([
            ['DOCTYPE', '<!DOCTYPE foo [<!ENTITY x "y">]><Network/>'],
            ['ENTITY', '<!ENTITY x SYSTEM "file:///etc/passwd"><Network/>'],
            ['lowercase doctype', '<!doctype html><Network/>'],
        ])('rejects XML with %s declarations before parsing', async (_label, xml) => {
            await expect(parser.parseXML(xml))
                .rejects.toThrow('XML with DTD or entity declarations is not supported');
        });

        it('rejects XML longer than maxDecompressedBytes before scanning DTDs', async () => {
            const tiny = new CbusProjectParser({ maxDecompressedBytes: 50 });
            const xml = '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY x "y">]>' + 'x'.repeat(100);
            await expect(tiny.parseXML(xml))
                .rejects.toThrow(/zip-bomb protection|exceeds .* bytes/i);
        });

        it('rejects XML with an excessive element-token count', async () => {
            const tiny = new CbusProjectParser({ maxXmlElementTokens: 8 });
            const xml = '<?xml version="1.0"?><r>' + '<i/>'.repeat(10) + '</r>';
            await expect(tiny.parseXML(xml))
                .rejects.toThrow(/too many elements/i);
        });

        it('rejects when xml2js throws synchronously instead of hanging the promise', async () => {
            await jest.isolateModulesAsync(async () => {
                jest.doMock('xml2js', () => ({
                    parseString: () => { throw new Error('sync boom'); }
                }));
                const IsolatedParser = require('../src/cbusProjectParser');
                const isolated = new IsolatedParser();
                await expect(isolated.parseXML('<?xml version="1.0"?><Network/>'))
                    .rejects.toThrow(/XML parse error: sync boom/);
            });
        });

        it('should handle Label attribute as alternative to TagName', async () => {
            const xml = `<?xml version="1.0"?>
                <Network Address="254">
                    <Application Address="56">
                        <Group Address="1" Label="Kitchen Via Label"/>
                    </Application>
                </Network>`;

            const result = await parser.parseXML(xml);
            expect(result.labels).toEqual({ '254/56/1': 'Kitchen Via Label' });
        });
    });

    describe('parse (auto-detect format)', () => {
        it('should parse raw XML from a Buffer', async () => {
            const xml = `<?xml version="1.0"?>
                <Network Address="254">
                    <Application Address="56">
                        <Group Address="1" TagName="Test"/>
                    </Application>
                </Network>`;

            const result = await parser.parse(Buffer.from(xml), 'test.xml');

            expect(result.labels).toEqual({ '254/56/1': 'Test' });
            expect(result.source).toBe('test.xml');
        });

        it('should parse a CBZ (ZIP) buffer', async () => {
            const xml = `<?xml version="1.0"?>
                <Network Address="254">
                    <Application Address="56">
                        <Group Address="5" TagName="From CBZ"/>
                    </Application>
                </Network>`;

            const zip = new AdmZip();
            zip.addFile('project.xml', Buffer.from(xml));
            const zipBuffer = zip.toBuffer();

            const result = await parser.parse(zipBuffer, 'project.cbz');

            expect(result.labels).toEqual({ '254/56/5': 'From CBZ' });
            expect(result.source).toBe('project.cbz');
        });

        it('should throw if CBZ contains neither XML nor a SQLite DB', async () => {
            const zip = new AdmZip();
            zip.addFile('readme.txt', Buffer.from('hello'));
            const zipBuffer = zip.toBuffer();

            await expect(parser.parse(zipBuffer, 'bad.cbz'))
                .rejects.toThrow('neither an XML export nor a SQLite project database');
        });

        it('rejects a genuine RAR (.cbr) with a clear, actionable message — not a cryptic XML error', async () => {
            // .cbr is Comic Book RAR, not a C-Bus format. The Android picker can
            // offer such files; without this guard the RAR bytes fall through to
            // the XML parser and produce "Non-whitespace before first tag".
            const rar = Buffer.concat([Buffer.from('Rar!\x1a\x07\x01\x00', 'latin1'), Buffer.alloc(32, 0xAB)]);
            await expect(parser.parse(rar, 'project.cbr'))
                .rejects.toThrow('RAR archives (.cbr) are not supported');
        });

        it('rejects arbitrary binary with the generic unsupported-file message', async () => {
            await expect(parser.parse(Buffer.alloc(40, 0x99), 'junk.bin'))
                .rejects.toThrow('Unsupported file');
        });

        it('still parses a ZIP that was misnamed .cbr in transfer (content-based detection)', async () => {
            // Karl-style artifact: a .cbz that gained a .cbr suffix via email.
            // The content is a real ZIP, so it must import despite the extension.
            const xml = '<?xml version="1.0"?><Network Address="254"><Application Address="56"><Group Address="9" TagName="Mislabelled"/></Application></Network>';
            const zip = new AdmZip();
            zip.addFile('project.xml', Buffer.from(xml));
            const result = await parser.parse(zip.toBuffer(), 'THEGAFF.cbz.cbr');
            expect(result.labels).toEqual({ '254/56/9': 'Mislabelled' });
        });

        it('parses a CBZ whose XML entry has an uppercase .XML extension (Toolkit on Windows)', async () => {
            const xml = '<?xml version="1.0"?><Network Address="254"><Application Address="56"><Group Address="7" TagName="Upper"/></Application></Network>';
            const zip = new AdmZip();
            zip.addFile('PROJECT.XML', Buffer.from(xml));
            const result = await parser.parse(zip.toBuffer(), 'project.cbz');
            expect(result.labels).toEqual({ '254/56/7': 'Upper' });
        });

        it('parses a CBZ where the project file has no .xml extension (content-sniffed)', async () => {
            const xml = '<?xml version="1.0"?><Network Address="254"><Application Address="56"><Group Address="8" TagName="Sniffed"/></Application></Network>';
            const zip = new AdmZip();
            zip.addFile('project.cbzdata', Buffer.from(xml));
            const result = await parser.parse(zip.toBuffer(), 'project.cbz');
            expect(result.labels).toEqual({ '254/56/8': 'Sniffed' });
        });

        // The declared size is attacker-controlled, and a declared 0 used to be
        // SKIPPED by the budget loop rather than treated as unknown. adm-zip's
        // own guard fails the same way - methods/inflater.js only applies
        // maxOutputLength when expectedLength > 0 - so one attacker-chosen value
        // switched off both defences. 51KB inflated to 50MB in testing.
        it('rejects a CBZ entry declaring a zero uncompressed size', async () => {
            const inner = new AdmZip();
            inner.addFile('payload.bin', Buffer.alloc(1024 * 1024, 0));
            const rebuilt = new AdmZip(inner.toBuffer());
            for (const entry of rebuilt.getEntries()) {
                entry.header.size = 0;
            }
            expect(() => parser._extractCBZ(rebuilt.toBuffer()))
                .toThrow(/declares no uncompressed size|zip-bomb protection/i);
        });

        it('still accepts an ordinary CBZ with honest entry sizes', () => {
            const zip = new AdmZip();
            zip.addFile('project.xml', Buffer.from('<?xml version="1.0"?><Installation><Network/></Installation>'));
            const result = parser._extractCBZ(zip.toBuffer());
            expect(result.kind).toBe('xml');
        });

        it('rejects a CBZ whose declared decompressed total exceeds the cap (zip-bomb protection)', async () => {
            // Build a real zip and configure the parser with a tiny cap so a
            // single small entry triggers the guard. The production default
            // is 100MB; we shrink it to 10 bytes here to exercise the same
            // code path without needing a malicious compressor.
            const tinyCapParser = new (require('../src/cbusProjectParser'))({ maxDecompressedBytes: 10 });
            const zip = new AdmZip();
            zip.addFile('project.xml', Buffer.from('<x>this content is more than 10 bytes</x>'));
            const zipBuffer = zip.toBuffer();

            await expect(tinyCapParser.parse(zipBuffer, 'bomb.cbz'))
                .rejects.toThrow(/zip-bomb protection|decompressed size exceeds/i);
        });

        // Declared header.size is attacker-controlled. For STORED entries
        // adm-zip returns the real payload length regardless of the lie, so a
        // small declared size must not bypass the post-inflate cap.
        it('rejects a CBZ whose actual inflated size exceeds the cap despite a small declared size', () => {
            const tinyCapParser = new CbusProjectParser({ maxDecompressedBytes: 1000 });
            const zip = new AdmZip();
            const content = Buffer.concat([
                Buffer.from('<?xml version="1.0"?><Network Address="254"/>'),
                Buffer.alloc(5000, 0x41)
            ]);
            const entry = zip.addFile('project.xml', content);
            // Force STORED so getData returns the full payload even when size is lied about.
            entry.header.method = 0;
            const rebuilt = new AdmZip(zip.toBuffer());
            for (const e of rebuilt.getEntries()) {
                if (!e.isDirectory) e.header.size = 100; // under the cap, but actual is ~5KB
            }
            expect(() => tinyCapParser._extractCBZ(rebuilt.toBuffer()))
                .toThrow(/zip-bomb protection|decompressed size exceeds/i);
        });

        // AdmZip's addFile sanitises path-traversal on write, so we cannot
        // craft a malicious archive from JS. Test the validator directly -
        // it's the same predicate _extractCBZ calls in production.
        it('_isSafeZipEntryName rejects path-traversal / absolute paths', () => {
            const { _isSafeZipEntryName } = require('../src/cbusProjectParser');
            expect(_isSafeZipEntryName('project.xml')).toBe(true);
            expect(_isSafeZipEntryName('subdir/project.xml')).toBe(true);
            expect(_isSafeZipEntryName('../etc/passwd')).toBe(false);
            expect(_isSafeZipEntryName('foo/../../etc/passwd')).toBe(false);
            expect(_isSafeZipEntryName('/etc/passwd')).toBe(false);
            expect(_isSafeZipEntryName('foo\\..\\..\\bar')).toBe(false);
            // Windows-style absolute paths must be rejected on every host OS,
            // not just Windows: path.isAbsolute() is platform-specific and a
            // POSIX host would otherwise let these through.
            expect(_isSafeZipEntryName('C:\\Windows\\system32')).toBe(false);
            expect(_isSafeZipEntryName('C:/Windows/system32')).toBe(false);
            expect(_isSafeZipEntryName('\\\\server\\share\\file')).toBe(false);
            expect(_isSafeZipEntryName('\\foo')).toBe(false);
            expect(_isSafeZipEntryName('D:relative')).toBe(false);
            expect(_isSafeZipEntryName('')).toBe(false);
            expect(_isSafeZipEntryName(undefined)).toBe(false);
        });

        it('_isZipSymlinkEntry detects Unix S_IFLNK attributes', () => {
            const { _isZipSymlinkEntry } = require('../src/cbusProjectParser');
            expect(_isZipSymlinkEntry({ header: { attr: 0 } })).toBe(false);
            expect(_isZipSymlinkEntry({ header: { attr: 0o100644 << 16 } })).toBe(false);
            expect(_isZipSymlinkEntry({ header: { attr: 0o120777 << 16 } })).toBe(true);
            expect(_isZipSymlinkEntry({ attr: 0o120777 << 16 })).toBe(true);
            expect(_isZipSymlinkEntry({})).toBe(false);
        });

        it('_preflightCbzEntries rejects symlink entries', () => {
            const { _preflightCbzEntries } = require('../src/cbusProjectParser');
            expect(() => _preflightCbzEntries([{
                isDirectory: false,
                entryName: 'project.xml',
                header: { attr: 0o120777 << 16, size: 12 }
            }], 1024)).toThrow(/symbolic link/i);
        });
    });
});

describe('CbusProjectParser — SQLite project DB (C-Bus Toolkit 1.17.x)', () => {
    const initSqlJs = require('sql.js');
    let dbBuffer;

    beforeAll(async () => {
        const SQL = await initSqlJs({ locateFile: (f) => require.resolve(`sql.js/dist/${f}`) });
        const db = new SQL.Database();
        db.run(`
            CREATE TABLE tagged_entity (id INTEGER PRIMARY KEY, tag_name TEXT, address TEXT);
            CREATE TABLE network (id INTEGER PRIMARY KEY, tagged_entity_id INTEGER);
            CREATE TABLE application (id INTEGER PRIMARY KEY, tagged_entity_id INTEGER, network_id INTEGER);
            CREATE TABLE _group (id INTEGER PRIMARY KEY, tagged_entity_id INTEGER, application_id INTEGER);
            INSERT INTO tagged_entity VALUES
                (1,'Local','254'),(2,'Lighting','56'),(3,'Garage Door Lamps','31'),
                (4,'Orange Wall','1'),(5,'Cooling','172'),(6,'Bedroom AC','1'),
                (7,'<Unused>','255');
            INSERT INTO network VALUES (1,1);
            INSERT INTO application VALUES (1,2,1),(2,5,1);
            INSERT INTO _group VALUES (1,3,1),(2,4,1),(3,6,2),(4,7,1);
        `);
        dbBuffer = Buffer.from(db.export());
        db.close();
    });

    it('extracts net/app/group labels from a bare SQLite .db buffer', async () => {
        const parser = new CbusProjectParser();
        const result = await parser.parse(dbBuffer, 'THEGAFF.db');
        expect(result.labels).toEqual({
            '254/56/31': 'Garage Door Lamps',
            '254/56/1': 'Orange Wall',
            '254/172/1': 'Bedroom AC'
        });
        expect(result.source).toBe('THEGAFF.db');
        expect(result.stats.labelCount).toBe(3);
    });

    it('extracts labels from a .cbz that contains a SQLite .db (Toolkit 1.17.6)', async () => {
        const AdmZip = require('adm-zip');
        const zip = new AdmZip();
        zip.addFile('THEGAFF.db', dbBuffer);
        const parser = new CbusProjectParser();
        const result = await parser.parse(zip.toBuffer(), 'THEGAFF.cbz');
        expect(result.labels['254/56/31']).toBe('Garage Door Lamps');
        expect(result.labels['254/172/1']).toBe('Bedroom AC');
    });

    it('honours the network filter', async () => {
        const parser = new CbusProjectParser();
        const result = await parser.parse(dbBuffer, 'x.db', { network: '999' });
        expect(result.labels).toEqual({});
    });

    it('skips the group-255 terminator row Toolkit writes per application (GitHub issue #41)', async () => {
        // The fixture includes a real-world Toolkit placeholder row:
        // group address 255 tagged '<Unused>' on the Lighting application.
        const parser = new CbusProjectParser();
        const result = await parser.parse(dbBuffer, 'THEGAFF.db');
        expect(Object.keys(result.labels).some((k) => k.endsWith('/255'))).toBe(false);
        expect(result.stats.groupCount).toBe(3);
        expect(result.stats.labelCount).toBe(3);
    });

    it('rejects a crafted SQLite database where a required table is a recursive CTE VIEW', async () => {
        const SQL = await initSqlJs({ locateFile: (f) => require.resolve(`sql.js/dist/${f}`) });
        const db = new SQL.Database();
        db.run(`
            CREATE TABLE tagged_entity (id INTEGER PRIMARY KEY, tag_name TEXT, address TEXT);
            CREATE TABLE network (id INTEGER PRIMARY KEY, tagged_entity_id INTEGER);
            CREATE TABLE application (id INTEGER PRIMARY KEY, tagged_entity_id INTEGER, network_id INTEGER);
            CREATE VIEW _group AS
                WITH RECURSIVE loop(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM loop)
                SELECT x AS id, 1 AS tagged_entity_id, 1 AS application_id FROM loop;
        `);
        const maliciousDb = Buffer.from(db.export());
        db.close();

        const parser = new CbusProjectParser();
        await expect(parser.parse(maliciousDb, 'evil.db')).rejects.toThrow(
            /"_group" must be a table, got "view"/
        );
    });

    it('rejects a SQLite database missing required Toolkit tables', async () => {
        const SQL = await initSqlJs({ locateFile: (f) => require.resolve(`sql.js/dist/${f}`) });
        const db = new SQL.Database();
        db.run('CREATE TABLE tagged_entity (id INTEGER PRIMARY KEY, tag_name TEXT, address TEXT);');
        const incompleteDb = Buffer.from(db.export());
        db.close();

        const parser = new CbusProjectParser();
        await expect(parser.parse(incompleteDb, 'empty.db')).rejects.toThrow(
            /missing required table/
        );
    });

    it('enforces maxSqliteRows when a SQLite database returns too many rows', async () => {
        const parser = new CbusProjectParser({ maxSqliteRows: 2 });
        await expect(parser.parse(dbBuffer, 'THEGAFF.db')).rejects.toThrow(
            /exceeds maximum of 2 rows/
        );
    });

    it('terminates a wedged SQLite worker on timeout without blocking the event loop', async () => {
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgateweb-sqlite-worker-'));
        const hangingWorker = path.join(tmpDir, 'hang-worker.js');
        fs.writeFileSync(hangingWorker, 'while (true) {}\n');

        let ticks = 0;
        const ticker = setInterval(() => {
            ticks += 1;
        }, 10);
        try {
            const parser = new CbusProjectParser({
                sqliteTimeoutMs: 60,
                _sqliteWorkerPath: hangingWorker
            });
            await expect(parser.parse(dbBuffer, 'hang.db')).rejects.toThrow(/timed out after 60ms/i);
            expect(ticks).toBeGreaterThan(0);
        } finally {
            clearInterval(ticker);
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    describe('worker failures', () => {
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        let dir;
        beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgateweb-sqlite-worker-')); });
        afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

        it.each([
            ['throws', "throw new Error('worker blew up');", /worker blew up/],
            ['exits without answering', 'process.exit(3);', /exited unexpectedly \(code 3\)/],
            ['reports failure without a message', "require('worker_threads').parentPort.postMessage({ ok: false });", /parse error/]
        ])('rejects when the worker %s', async (_name, source, expected) => {
            const worker = path.join(dir, 'worker.js');
            fs.writeFileSync(worker, source);
            const parser = new CbusProjectParser({ _sqliteWorkerPath: worker });
            await expect(parser.parse(dbBuffer, 'x.db')).rejects.toThrow(expected);
        });
    });

    it('extractSqliteLabels directly extracts rows, filters networks, and enforces schema/row limits', async () => {
        const { extractSqliteLabels } = require('../src/cbusProjectSqliteWorker');
        const res = await extractSqliteLabels(dbBuffer, { networkFilter: '254' });
        expect(res.stats.labelCount).toBe(3);

        const filteredOut = await extractSqliteLabels(dbBuffer, { networkFilter: '999' });
        expect(filteredOut.labels).toEqual({});

        await expect(extractSqliteLabels(dbBuffer, { maxRows: 2 })).rejects.toThrow(
            /exceeds maximum of 2 rows/
        );

        const SQL = await initSqlJs({ locateFile: (f) => require.resolve(`sql.js/dist/${f}`) });
        const db = new SQL.Database();
        db.run(`
            CREATE TABLE tagged_entity (id INTEGER PRIMARY KEY, tag_name TEXT, address TEXT);
            CREATE TABLE network (id INTEGER PRIMARY KEY, tagged_entity_id INTEGER);
            CREATE TABLE application (id INTEGER PRIMARY KEY, tagged_entity_id INTEGER, network_id INTEGER);
            CREATE VIEW _group AS SELECT 1 AS id, 1 AS tagged_entity_id, 1 AS application_id;
        `);
        const viewDb = Buffer.from(db.export());
        db.close();
        await expect(extractSqliteLabels(viewDb)).rejects.toThrow(/"_group" must be a table, got "view"/);
    });
});
