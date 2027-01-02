#!/usr/bin/env node

var redisURL = process.env.REDIS_URL ? {url: process.env.REDIS_URL} : undefined

var fs = require('fs'),
    pathtool = require('path'),
    redis = require('redis'),
    rcl = redisURL ? redis.createClient(redisURL): redis.createClient(),
    wflib = require('../wflib').init(rcl),
    Engine = require('../engine2'),
    readVars = require('../utils/readvars.js'),
    glob = require('glob'),
    clog = require('./consoleLogger');

function load_plugin(plugins, plugin_name) {
    try {
        var Plugin = require(plugin_name);
        plugins.push(new Plugin());
    } catch (err) {
        clog.error("Plugin module:", plugin_name, "not found!");
        clog.error(err);
        process.exit(1);
    }
}

// Opens a log file and returns an event listener that appends each event to it as one line.
// It writes synchronously, because the process can end, or be killed, at any time.
function logTo(filename) {
    var file = fs.openSync(filename, 'a');
    return function () {
        try {
            // unlike writeSync, appendFileSync repeats a write that was cut short
            fs.appendFileSync(file, JSON.stringify(arguments) + '\n');
        } catch (err) { // not thrown, because a task function that reported its result could catch it
            clog.error("Cannot write to", filename + ":", err);
            process.exit(1);
        }
    };
}


/*
** Function hflowStartServer: start HyperFlow server
** TODO: support external IP address and configurable port number
** 
*/
function hflowStartServer() {
    var server = require('../server/hyperflow-server.js')(rcl, wflib);
    let hostname = '127.0.0.1', port = process.env.PORT;
    server.listen(port, hostname, () => { 
        console.log("HyperFlow server started at: http://%s:%d", server.address().address, server.address().port);
    });
}


/*
** Function hflowRun: run a workflow
** 
** Parameters are passed as 'opts' -- docopt JSON object from 'hflow' command:
**  '<workflow_dir_or_file>': (string/null) -- path to 'workflow'json' or directory that contains it
**  '--log-provenance': (true/false) -- if true, provenance will be logged
**  '--persist': (true/false) -- if true, workflow state will be persisted
**  '--provenance-output': (string/null) -- path to file where provenance should be saved (defaults to 'provenance_log.txt')
**  '--var': (array of strings) -- some {{vars}} can be passed using this array
**  '-p': (true/false) -- if true, load plugin modules
**  recover: (true/false) -- if true, this is a recovery mode (workflow is replayed from a recovery file)
**  '<persistence-log>': (string/null) -- name/path to the recovery file (must be set if 'recover' is true)
**  '<plugin_module_name>': (array of strings) -- array of plugin modules to be loaded
**
** Returns runCb(engine, wfId, wfName):
** - engine: Engine object that represents the execution of the worklfow
** - wfId: unique workflow identifier
** - wfName: workflow name (from workflow.json)
*/   
function hflowRun(opts, runCb) {
    var dbId = 0, 
        plugins = [],
        recoveryMode = false, 
        recoveryData, 
        wfDirFull; // logged in the persistence journal

    if (opts['-p']) {
        opts['<plugin_module_name>'].forEach((plugin_name) => load_plugin(plugins, plugin_name));
    }

    if (opts.recover) {
        let recoverVars = opts['--var'];
        [ recoveryData, opts ] = readRecoveryData(opts['<persistence-log>']);
        opts['--var'] = [].concat(opts['--var'] || [], recoverVars || []); // a later value replaces an earlier one
        clog.debug(recoveryData, opts);
        recoveryMode = true;
    }

    var wfVars = readVars([], opts['--var']);

    // Find path to 'workflow.json'. If this is recovery, full wf dir path was already read from the journal
    var wfpath = recoveryMode ? recoveryData.wfDirFull: opts['<workflow_dir_or_file>'], 
        wfstats = fs.lstatSync(wfpath),
        wffile;

    if (wfstats.isDirectory()) {
        wffile = pathtool.join(wfpath, "workflow.json");
    } else if (wfstats.isFile()) {
        wffile = wfpath;
        wfpath = pathtool.dirname(wfpath);
    }

    wfDirFull = pathtool.resolve(wfpath);
    if (recoveryMode && recoveryData.wffile) { // not every journal names the file
        wffile = recoveryData.wffile;
    }

    // Read workflow configuration files if exist
    // all files matching pattern `workflow.config[.name].json` will be matched
    // all config will be passed to workflow functions via `context.appConfig[.name]`
    var wfConfig = {};
    // 1. Look for main config file -- workflow.config.json
    var wfConfigFilePath = pathtool.join(wfDirFull, "workflow.config.json");
    if (fs.existsSync(wfConfigFilePath)) {
        try {
            let rawdata = fs.readFileSync(wfConfigFilePath);
            wfConfig = JSON.parse(rawdata);
        } catch(e) {
            clog.error("Error reading/parsing workflow config file:", e);
        }
    }
    // 2. Look for secondary config files -- workflow.config.{name}.json
    let globOpts = {"cwd": wfDirFull, "absolute": true};
    var configFiles = glob.sync("workflow.config.*.json", globOpts);
    configFiles.forEach(function(file) {
        try {
            let rawdata = fs.readFileSync(file);
            let secondaryConfig = JSON.parse(rawdata);
            let match = file.match(/workflow\.config\.(.*).json/);
            let name = match[1];
            wfConfig[name] = secondaryConfig;
        } catch (e) {
            clog.error("Error reading/parsing workflow config file ", file, e);
        }
    });

    var runWf = function(wfId, wfName, wfJson, cb) {
        var config = wfConfig;
        config["emulate"] = "false";
        config["workdir"] = wfDirFull;
        
        if (recoveryMode) {
            config.recoveryData = recoveryData;
            config.recovery = true;
        }

        //console.log(JSON.stringify(recoveryData, null, 2));
        //process.exit(1);

        var engine = new Engine(config, wflib, wfId, async function(err) {
            // This represent custom plugin listening on event from available eventServer
            // engine.eventServer.on('trace.*', function(exec, args) {
            //   console.log('Event captured: ' + exec + ' ' + args + ' job done');
            // });

            await Promise.all(
                plugins.map(function(plugin) {
                    let config = {};
                    if (plugin.pgType == "scheduler") {
                        config.wfJson = wfJson;
                        config.wfId = wfId;
                    }
                    return plugin.init(rcl, wflib, engine, config);
                }
            ));

            engine.syncCb = function () {
                process.exit();
            }

            if (opts['--log-provenance']) {
                engine.logProvenance = true;
                var provenance_output = opts['--provenance-output'] || 'provenance_log.txt';
                if (!pathtool.isAbsolute(provenance_output)) {
                    provenance_output = pathtool.join(process.cwd(), provenance_output);
                }
                engine.eventServer.on('prov', logTo(provenance_output));
            }

            if (opts['--persist']) { // enable persistence of workflow execution state
                // TODO: implement a plugin for different persistence backends
                // FIXME: generate unique persist-log file name
                var date = new Date().toISOString().replace(new RegExp('[T:.]', 'g'), '-').replace('Z', '');
                var logFileName = (wfName ? wfName: 'wf').concat('.' + date + ".log");
                clog.info("Persistence log:", logFileName);
                var persistlog=pathtool.join(wfDirFull, logFileName);
                engine.eventServer.on('persist', logTo(persistlog));
            }

            // we persist the full workflow directory path, execution options used to run the workflow, and the workflow file
            engine.eventServer.emit('persist', ["info", wfDirFull, JSON.stringify(opts), pathtool.resolve(wffile)]);

            engine.runInstance(function(err) {
                clog.info("Wf id="+wfId);
                cb(engine);
            });
        });
    }

    var createWf = function(cb) {
        rcl.select(dbId, function(err, rep) {
            //rcl.flushdb(function(err, rep) { // flushing db here deletes the global 'hfid' entry (created earlier)
            if (err) throw err;
                wflib.createInstanceFromFile(wffile, '', { vars: wfVars }, function(err, id, wfJson) {
                cb(err, id, wfJson.name, wfJson);
            });
            //});
        });
    }

    var startWf = function() {
        createWf(function (err, wfId, wfName, wfJson) {
            runWf(wfId, wfName, wfJson, function(engine) {
                if (runCb) {
                    runCb(null, engine, wfId, wfName);
                }
            });
        });
    }

    startWf();
}

function readRecoveryData(recoveryFile) {
    var recoveryData = { 'input': [], 'outputs': {}, 'settings': {} };
    var text = fs.readFileSync(recoveryFile, 'utf8');
    var persistLog = text.trim().split('\n');
    var opts;

    if (!text.endsWith('\n')) { // the run was killed, or the disk was full, while it wrote the last entry
        try {
            JSON.parse(persistLog.at(-1));
        } catch (err) {
            clog.warn("Ignoring the incomplete last entry of", recoveryFile);
            persistLog.pop();
        }
    }

    persistLog.forEach((entry, index) => persistLog[index] = JSON.parse(entry));
    persistLog.forEach(function(plogentry) {
        let entry = plogentry['1'];
        let settings = plogentry['2'];
        if (entry[0] == 'info') { // full wf dir path, command line options and workflow file
            recoveryData.wfDirFull = entry[1]; 
            recoveryData.wffile = entry[3];
            opts = JSON.parse(entry[2]); // we recover command line options used to run the workflow
        } else if (entry[0] == 'input') {
            var sigData = entry[2];
            delete sigData.sigIdx;
            recoveryData['input'].push(sigData);
        } else if (entry[0] == 'fired') {
            var procId = entry[2], 
            firingId = entry[3], 
            outs = entry[4],
            key = procId + '_' + firingId;
            recoveryData.outputs[key] = outs;
            if (settings) { // additional annotations, flags, e.g. 'forceRecompute'
                recoveryData.settings[key] = settings;
            }
        }
    });

    return  [ recoveryData, opts ];
}

function hflowSend() {
    console.log("send signal to a workflow: not implemented");
}

exports.hflowRun = hflowRun;
exports.hflowStartServer = hflowStartServer;