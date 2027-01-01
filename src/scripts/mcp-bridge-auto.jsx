// mcp-bridge-auto.jsx
// Auto-running MCP Bridge panel for After Effects

// After Effects ignores #targetengine for ScriptUI panels: the panel runs in the shared "main"
// engine, where other scripts (osascript DoScriptFile, File > Scripts, extensions such as the
// Higgsfield panel) also run. Everything below is wrapped in one function so none of its names
// (deleteLayer, panel, isChecking, checkForCommands...) can be replaced by another script, or
// replace theirs. The only global is the aeMcpBridge object (timer entry point, restart, state).
#targetengine "aeMcpBridge"

(function (thisObj) {

// Remove #include directives as we define functions below
/*
#include "createComposition.jsx"
#include "createTextLayer.jsx"
#include "createShapeLayer.jsx"
#include "createSolidLayer.jsx"
#include "setLayerProperties.jsx"
*/

// --- Function Definitions ---

// --- createComposition (from createComposition.jsx) --- 
function createComposition(args) {
    try {
        var name = args.name || "New Composition";
        var width = parseInt(args.width) || 1920;
        var height = parseInt(args.height) || 1080;
        var pixelAspect = parseFloat(args.pixelAspect) || 1.0;
        var duration = parseFloat(args.duration) || 10.0;
        var frameRate = parseFloat(args.frameRate) || 30.0;
        var bgColor = args.backgroundColor ? [args.backgroundColor.r/255, args.backgroundColor.g/255, args.backgroundColor.b/255] : [0, 0, 0];
        var newComp = app.project.items.addComp(name, width, height, pixelAspect, duration, frameRate);
        if (args.backgroundColor) {
            newComp.bgColor = bgColor;
        }
        return JSON.stringify({
            status: "success", message: "Composition created successfully",
            composition: { name: newComp.name, id: newComp.id, width: newComp.width, height: newComp.height, pixelAspect: newComp.pixelAspect, duration: newComp.duration, frameRate: newComp.frameRate, bgColor: newComp.bgColor }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- createTextLayer (from createTextLayer.jsx) ---
// Undo a half finished add: a command that fails must not leave an empty layer or effect behind
function mcpRemoveQuietly(item) {
    if (item) { try { item.remove(); } catch (e) {} }
}

// Is this PostScript name really installed? After Effects also lists the missing fonts a project uses (isSubstitute).
// null = this After Effects version cannot tell.
function mcpFontInstalled(psName) {
    if (!app.fonts || typeof app.fonts.getFontsByPostScriptName !== "function") { return null; }
    var found = app.fonts.getFontsByPostScriptName(psName);
    for (var i = 0; found && i < found.length; i++) { if (!found[i].isSubstitute) { return true; } }
    return false;
}

// PostScript name for a font given as PostScript name ("ArialMT") or as family name ("Arial")
function mcpResolveFont(name) {
    if (mcpFontInstalled(name) !== false) { return name; }
    if (typeof app.fonts.getFontsByFamilyNameAndStyleName === "function") {
        var byFamily = app.fonts.getFontsByFamilyNameAndStyleName(name, "Regular");
        for (var i = 0; byFamily && i < byFamily.length; i++) { if (!byFamily[i].isSubstitute) { return byFamily[i].postScriptName; } }
    }
    throw new Error("Font '" + name + "' is not installed. Use list-fonts to search.");
}

// A new text layer starts with whatever the Character panel was last set to (tracking, baseline shift...): plain values instead
function mcpPlainCharStyle(doc) {
    var plain = { applyFill: true, applyStroke: false, tracking: 0, baselineShift: 0, autoLeading: true, horizontalScale: 1, verticalScale: 1,
        tsume: 0, fauxBold: false, fauxItalic: false, allCaps: false, smallCaps: false, superscript: false, subscript: false };
    // some of these are read-only in older versions
    for (var k in plain) { if (plain.hasOwnProperty(k)) { try { if (doc[k] !== plain[k]) { doc[k] = plain[k]; } } catch (e) {} } }
}

// End of a new layer: after the given duration, otherwise the end of the comp
function mcpSetNewLayerEnd(layer, comp, startTime, duration) {
    if (duration > 0) { layer.outPoint = startTime + duration; }
    else if (startTime < comp.duration) { layer.outPoint = comp.duration; }
}

function createTextLayer(args) {
    var textLayer = null; // removed again when a later step fails
    try {
        var compName = args.compName || "";
        var text = String(args.text || "Text Layer").replace(/\r\n|\n/g, "\r"); // After Effects breaks lines at \r
        var position = args.position; // default: the comp center (set once the comp is known)
        var fontSize = args.fontSize || 72;
        var color = args.color || [1, 1, 1]; 
        var startTime = args.startTime || 0;
        var duration = args.duration; // default: up to the end of the comp
        var fontFamily = args.fontFamily || "ArialMT"; // PostScript or family name
        var alignment = args.alignment || "center"; 
        // A compName that does not exist is an error (no silent fall back to the active comp)
        var comp = mcpFindComp(args);
        if (!position) { position = [comp.width / 2, comp.height / 2]; }
        fontFamily = mcpResolveFont(fontFamily);
        textLayer = comp.layers.addText(text);
        var textProp = textLayer.property("ADBE Text Properties").property("ADBE Text Document");
        var textDocument = textProp.value;
        mcpPlainCharStyle(textDocument);
        textDocument.fontSize = fontSize;
        textDocument.fillColor = color;
        textDocument.font = fontFamily;
        if (alignment === "left") { textDocument.justification = ParagraphJustification.LEFT_JUSTIFY; } 
        else if (alignment === "center") { textDocument.justification = ParagraphJustification.CENTER_JUSTIFY; } 
        else if (alignment === "right") { textDocument.justification = ParagraphJustification.RIGHT_JUSTIFY; }
        textProp.setValue(textDocument);
        if (args.name) { textLayer.name = String(args.name); } // otherwise After Effects names it after its text
        textLayer.property("Position").setValue(position);
        textLayer.startTime = startTime;
        mcpSetNewLayerEnd(textLayer, comp, startTime, duration);
        return JSON.stringify({
            status: "success", message: "Text layer created successfully",
            layer: { name: textLayer.name, index: textLayer.index, type: "text", inPoint: textLayer.inPoint, outPoint: textLayer.outPoint, position: textLayer.property("Position").value }
        }, null, 2);
    } catch (error) {
        mcpRemoveQuietly(textLayer);
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- createShapeLayer (from createShapeLayer.jsx) --- 
function createShapeLayer(args) {
    var shapeLayer = null; // removed again when a later step fails
    try {
        var compName = args.compName || "";
        var shapeType = args.shapeType || "rectangle"; 
        var position = args.position; // default: the comp center (set once the comp is known)
        var size = args.size || [200, 200]; 
        var fillColor = args.fillColor || [1, 0, 0]; 
        var strokeColor = args.strokeColor || [0, 0, 0]; 
        var strokeWidth = args.strokeWidth || 0; 
        var startTime = args.startTime || 0;
        var duration = args.duration; // default: up to the end of the comp
        var name = args.name || "Shape Layer";
        var points = args.points || 5; 
        // A compName that does not exist is an error (no silent fall back to the active comp)
        var comp = mcpFindComp(args);
        if (!position) { position = [comp.width / 2, comp.height / 2]; }
        shapeLayer = comp.layers.addShape();
        shapeLayer.name = name;
        var contents = shapeLayer.property("Contents"); 
        var shapeGroup = contents.addProperty("ADBE Vector Group");
        var groupContents = shapeGroup.property("Contents"); 
        var shapePathProperty;
        if (shapeType === "rectangle") {
            shapePathProperty = groupContents.addProperty("ADBE Vector Shape - Rect");
            shapePathProperty.property("Size").setValue(size);
        } else if (shapeType === "ellipse") {
            shapePathProperty = groupContents.addProperty("ADBE Vector Shape - Ellipse");
            shapePathProperty.property("Size").setValue(size);
        } else if (shapeType === "polygon" || shapeType === "star") { 
            shapePathProperty = groupContents.addProperty("ADBE Vector Shape - Star");
            // 1 = star, 2 = polygon (a polygon has no inner radius)
            shapePathProperty.property("ADBE Vector Star Type").setValue(shapeType === "star" ? 1 : 2);
            shapePathProperty.property("Points").setValue(points);
            shapePathProperty.property("Outer Radius").setValue(size[0] / 2);
            if (shapeType === "star") { shapePathProperty.property("Inner Radius").setValue(size[0] / 3); }
        }
        var fill = groupContents.addProperty("ADBE Vector Graphic - Fill");
        fill.property("Color").setValue(fillColor);
        fill.property("Opacity").setValue(100);
        if (strokeWidth > 0) {
            var stroke = groupContents.addProperty("ADBE Vector Graphic - Stroke");
            stroke.property("Color").setValue(strokeColor);
            stroke.property("Stroke Width").setValue(strokeWidth);
            stroke.property("Opacity").setValue(100);
        }
        shapeLayer.property("Position").setValue(position);
        shapeLayer.startTime = startTime;
        mcpSetNewLayerEnd(shapeLayer, comp, startTime, duration);
        return JSON.stringify({
            status: "success", message: "Shape layer created successfully",
            layer: { name: shapeLayer.name, index: shapeLayer.index, type: "shape", shapeType: shapeType, inPoint: shapeLayer.inPoint, outPoint: shapeLayer.outPoint, position: shapeLayer.property("Position").value }
        }, null, 2);
    } catch (error) {
        mcpRemoveQuietly(shapeLayer);
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- createCamera ---
function createCamera(args) {
    var cameraLayer = null; // removed again when a later step fails
    try {
        var compName = args.compName || "";
        var name = args.name || "Camera";
        var zoom = args.zoom || 1777.78; // about 33 mm in a 1920 px wide comp
        var position = args.position; // Optional [x, y, z]
        var pointOfInterest = args.pointOfInterest; // Optional [x, y, z]
        var oneNode = args.oneNode || false; // If true, create a one-node camera (no point of interest)

        // A compName that does not exist is an error (no silent fall back to the active comp)
        var comp = mcpFindComp(args);

        var centerPoint = [comp.width / 2, comp.height / 2];
        cameraLayer = comp.layers.addCamera(name, centerPoint);
        cameraLayer.property("Camera Options").property("Zoom").setValue(zoom);

        if (oneNode) {
            cameraLayer.autoOrient = AutoOrientType.NO_AUTO_ORIENT;
        }

        // addCamera only centres the point of interest and leaves the camera itself at x 0, y 0.
        // At a distance of the zoom, layers at z 0 show at their real size.
        if (position === undefined || position === null) { position = [centerPoint[0], centerPoint[1], -zoom]; }
        cameraLayer.property("Position").setValue(position);

        if (pointOfInterest !== undefined && pointOfInterest !== null && !oneNode) {
            cameraLayer.property("Point of Interest").setValue(pointOfInterest);
        }

        var result = {
            name: cameraLayer.name,
            index: cameraLayer.index,
            zoom: cameraLayer.property("Camera Options").property("Zoom").value,
            position: cameraLayer.property("Position").value,
            oneNode: oneNode
        };
        if (!oneNode) {
            result.pointOfInterest = cameraLayer.property("Point of Interest").value;
        }

        return JSON.stringify({
            status: "success",
            message: "Camera created successfully",
            layer: result
        }, null, 2);
    } catch (error) {
        mcpRemoveQuietly(cameraLayer);
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- duplicateLayer ---
function duplicateLayer(args) {
    try {
        var compName = args.compName || "";
        var layerIndex = args.layerIndex;
        var layerName = args.layerName || "";
        var newName = args.newName; // optional rename

        var comp = mcpFindComp(args);

        var layer = mcpFindLayer(comp, args);

        var newLayer = layer.duplicate();
        if (newName) { newLayer.name = newName; }

        return JSON.stringify({
            status: "success",
            message: "Layer duplicated successfully",
            original: { name: layer.name, index: layer.index },
            duplicate: { name: newLayer.name, index: newLayer.index }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- deleteLayer ---
function deleteLayer(args) {
    try {
        var compName = args.compName || "";
        var layerIndex = args.layerIndex;
        var layerName = args.layerName || "";

        var comp = mcpFindComp(args);

        var layer = mcpFindLayer(comp, args);

        var deletedName = layer.name;
        var deletedIndex = layer.index;
        layer.remove();

        return JSON.stringify({
            status: "success",
            message: "Layer deleted successfully",
            deleted: { name: deletedName, index: deletedIndex }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- deleteProjectItems: delete comps, folders, footage or solids from the project ---
// args: names [..] and/or itemIds [..], type ("any" | "composition" | "folder" | "footage" | "solid"),
// dryRun (only report), force (also delete non-empty folders and items used in other comps).
// All or nothing: if one item is blocked or not found, nothing is deleted. One undo step.
function mcpItemType(item) {
    if (item instanceof CompItem) { return "composition"; }
    if (item instanceof FolderItem) { return "folder"; }
    if (item instanceof FootageItem) { return (item.mainSource instanceof SolidSource) ? "solid" : "footage"; }
    return "other";
}

function mcpItemPath(item) {
    var parts = [];
    var f = item.parentFolder;
    while (f && f !== app.project.rootFolder) { parts.unshift(f.name); f = f.parentFolder; }
    parts.push(item.name);
    return parts.join(" / ");
}

function deleteProjectItems(args) {
    try {
        var proj = app.project;
        var type = args.type || "any";
        var validTypes = { any: 1, composition: 1, folder: 1, footage: 1, solid: 1 };
        if (!validTypes[type]) { throw new Error("type must be any, composition, folder, footage or solid"); }
        var names = args.names || (args.name ? [args.name] : []);
        var ids = args.itemIds || [];
        if (!names.length && !ids.length) { throw new Error("Give names or itemIds of the items to delete"); }

        var targets = [], problems = [], i, j, k;
        function isTarget(item) {
            for (var t = 0; t < targets.length; t++) { if (targets[t] === item) { return true; } }
            return false;
        }
        function addTarget(item) { if (!isTarget(item)) { targets.push(item); } }
        for (i = 0; i < ids.length; i++) {
            var byId = null;
            for (j = 1; j <= proj.numItems; j++) { if (proj.item(j).id === ids[i]) { byId = proj.item(j); break; } }
            if (!byId) { problems.push("No project item with id " + ids[i]); }
            else { addTarget(byId); }
        }
        for (i = 0; i < names.length; i++) {
            var found = [];
            for (j = 1; j <= proj.numItems; j++) {
                var it = proj.item(j);
                if (it.name === names[i] && (type === "any" || mcpItemType(it) === type)) { found.push(it); }
            }
            if (!found.length) {
                problems.push("No " + (type === "any" ? "project item" : type) + " named '" + names[i] + "'");
            } else if (found.length > 1) {
                var list = [];
                for (k = 0; k < found.length; k++) { list.push(mcpItemType(found[k]) + " id " + found[k].id + " (" + mcpItemPath(found[k]) + ")"); }
                problems.push(found.length + " items are named '" + names[i] + "': " + list.join(", ") + ". Use itemIds or type to pick");
            } else {
                addTarget(found[0]);
            }
        }

        // Everything that goes away: the targets plus the contents of target folders
        var removed = [];
        function isRemoved(item) {
            for (var r = 0; r < removed.length; r++) { if (removed[r] === item) { return true; } }
            return false;
        }
        function collect(item) {
            if (isRemoved(item)) { return; }
            removed.push(item);
            if (item instanceof FolderItem) { for (var c = 1; c <= item.numItems; c++) { collect(item.item(c)); } }
        }
        for (i = 0; i < targets.length; i++) { collect(targets[i]); }

        var report = [], blocked = [];
        for (i = 0; i < targets.length; i++) {
            var tItem = targets[i];
            // Items inside another target folder go away with that folder
            var inside = false, pf = tItem.parentFolder;
            while (pf && pf !== proj.rootFolder) {
                for (k = 0; k < targets.length; k++) { if (targets[k] === pf) { inside = true; } }
                pf = pf.parentFolder;
            }
            var entry = { id: tItem.id, name: tItem.name, type: mcpItemType(tItem), path: mcpItemPath(tItem) };
            if (inside) { entry.note = "inside another folder being deleted"; }
            if (tItem instanceof FolderItem && tItem.numItems > 0) {
                // Contents that are on the list themselves do not stand in the way of deleting the folder
                var contents = 0, unlisted = 0;
                for (k = 0; k < removed.length; k++) {
                    var p2 = removed[k].parentFolder;
                    while (p2 && p2 !== proj.rootFolder) { if (p2 === tItem) { contents++; if (!isTarget(removed[k])) { unlisted++; } break; } p2 = p2.parentFolder; }
                }
                entry.containedItems = contents;
                if (unlisted && !args.force) {
                    blocked.push("Folder '" + tItem.name + "' is not empty (" + contents + " items inside" +
                        (unlisted < contents ? ", " + unlisted + " of them not on the list" : "") + ")");
                }
            }
            report.push(entry);
        }
        // Items (or folder contents) still used as layers in comps that stay
        var usedWarnings = [];
        for (i = 0; i < removed.length; i++) {
            var u = removed[i];
            if (!(u instanceof CompItem || u instanceof FootageItem)) { continue; }
            var users = [];
            for (k = 0; k < u.usedIn.length; k++) { if (!isRemoved(u.usedIn[k])) { users.push(u.usedIn[k].name); } }
            if (users.length) {
                var msg = mcpItemType(u) + " '" + u.name + "' is used as a layer in: " + users.join(", ");
                if (args.force) { usedWarnings.push(msg + " (those layers are removed too)"); }
                else { blocked.push(msg); }
            }
        }

        if (problems.length) {
            return JSON.stringify({ status: "error", message: "Nothing deleted. " + problems.join(". ") + ".", found: report }, null, 2);
        }
        if (blocked.length) {
            return JSON.stringify({ status: "error", message: "Nothing deleted. " + blocked.join(". ") + ". Use force: true to delete anyway.", wouldDelete: report }, null, 2);
        }
        var result = { status: "success", totalItems: removed.length };
        if (usedWarnings.length) { result.warnings = usedWarnings; }
        if (args.dryRun) {
            result.message = "Dry run: nothing deleted";
            result.wouldDelete = report;
            return JSON.stringify(result, null, 2);
        }

        app.beginUndoGroup("MCP Delete Project Items");
        try {
            for (i = 0; i < targets.length; i++) {
                if (!report[i].note) { targets[i].remove(); }
            }
        } finally {
            app.endUndoGroup();
        }
        result.message = "Deleted " + removed.length + " project item(s). Edit > Undo restores them in one step.";
        result.deleted = report;
        return JSON.stringify(result, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- setLayerMask: create or modify a mask on a layer ---
function setLayerMask(args) {
    try {
        var compName = args.compName || "";
        var layerIndex = args.layerIndex;
        var layerName = args.layerName || "";
        var maskIndex = args.maskIndex; // optional — if provided, modify existing mask
        var maskPath = args.maskPath; // array of [x, y] points defining the mask shape
        var maskRect = args.maskRect; // shorthand: {top, left, width, height} for rectangular masks
        var maskMode = args.maskMode || "add"; // "add", "subtract", "intersect", "none"
        var maskFeather = args.maskFeather; // optional [x, y] feather
        var maskOpacity = args.maskOpacity; // optional 0-100
        var maskExpansion = args.maskExpansion; // optional pixels
        var maskName = args.maskName; // optional rename

        // A compName that does not exist is an error (no silent fall back to the active comp)
        var comp = mcpFindComp(args);

        var layer = mcpFindLayer(comp, args);

        // Build the mask shape
        var shapePoints = [];
        if (maskRect) {
            // Rectangle shorthand
            var t = maskRect.top || 0;
            var l = maskRect.left || 0;
            var w = maskRect.width || comp.width;
            var h = maskRect.height || comp.height;
            shapePoints = [[l, t], [l + w, t], [l + w, t + h], [l, t + h]];
        } else if (maskPath && maskPath.length >= 3) {
            shapePoints = maskPath;
        } else {
            throw new Error("Must provide either maskRect or maskPath with at least 3 points");
        }

        // Create the shape object
        var myShape = new Shape();
        var vertices = [];
        for (var p = 0; p < shapePoints.length; p++) {
            vertices.push(shapePoints[p]);
        }
        myShape.vertices = vertices;
        myShape.closed = true;

        var changed = [];
        var mask;

        if (maskIndex !== undefined && maskIndex !== null) {
            // Modify existing mask
            if (maskIndex > 0 && maskIndex <= layer.property("Masks").numProperties) {
                mask = layer.property("Masks").property(maskIndex);
            } else {
                throw new Error("Mask index out of bounds: " + maskIndex);
            }
            mask.property("Mask Path").setValue(myShape);
            changed.push("maskPath");
        } else {
            // Create new mask
            mask = layer.property("Masks").addProperty("Mask");
            mask.property("Mask Path").setValue(myShape);
            changed.push("newMask");
        }

        // Set mask mode
        var modes = {
            "none": MaskMode.NONE,
            "add": MaskMode.ADD,
            "subtract": MaskMode.SUBTRACT,
            "intersect": MaskMode.INTERSECT,
            "lighten": MaskMode.LIGHTEN,
            "darken": MaskMode.DARKEN,
            "difference": MaskMode.DIFFERENCE
        };
        if (modes[maskMode] !== undefined) {
            mask.maskMode = modes[maskMode];
            changed.push("maskMode");
        }

        if (maskFeather !== undefined && maskFeather !== null) {
            mask.property("Mask Feather").setValue(maskFeather);
            changed.push("maskFeather");
        }
        if (maskOpacity !== undefined && maskOpacity !== null) {
            mask.property("Mask Opacity").setValue(maskOpacity);
            changed.push("maskOpacity");
        }
        if (maskExpansion !== undefined && maskExpansion !== null) {
            mask.property("Mask Expansion").setValue(maskExpansion);
            changed.push("maskExpansion");
        }
        if (maskName) {
            mask.name = maskName;
            changed.push("maskName");
        }

        return JSON.stringify({
            status: "success",
            message: "Mask set successfully",
            layer: { name: layer.name, index: layer.index },
            mask: {
                name: mask.name,
                index: mask.propertyIndex,
                mode: maskMode,
                changedProperties: changed
            }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- createSolidLayer (from createSolidLayer.jsx) ---
function createSolidLayer(args) {
    var solidLayer = null; // removed again when a later step fails
    try {
        var compName = args.compName || "";
        var color = args.color || [1, 1, 1]; 
        var name = args.name || "Solid Layer";
        var position = args.position; // default: the comp center (set once the comp is known)
        var size = args.size; 
        var startTime = args.startTime || 0;
        var duration = args.duration; // default: up to the end of the comp
        var isAdjustment = args.isAdjustment || false; 
        // A compName that does not exist is an error (no silent fall back to the active comp)
        var comp = mcpFindComp(args);
        if (!position) { position = [comp.width / 2, comp.height / 2]; }
        if (!size) { size = [comp.width, comp.height]; }
        if (isAdjustment) {
            solidLayer = comp.layers.addSolid([0, 0, 0], name, size[0], size[1], 1);
            solidLayer.adjustmentLayer = true;
        } else {
            solidLayer = comp.layers.addSolid(color, name, size[0], size[1], 1);
        }
        solidLayer.property("Position").setValue(position);
        solidLayer.startTime = startTime;
        mcpSetNewLayerEnd(solidLayer, comp, startTime, duration);
        return JSON.stringify({
            status: "success", message: isAdjustment ? "Adjustment layer created successfully" : "Solid layer created successfully",
            layer: { name: solidLayer.name, index: solidLayer.index, type: isAdjustment ? "adjustment" : "solid", inPoint: solidLayer.inPoint, outPoint: solidLayer.outPoint, position: solidLayer.property("Position").value, isAdjustment: solidLayer.adjustmentLayer }
        }, null, 2);
    } catch (error) {
        mcpRemoveQuietly(solidLayer && solidLayer.source); // takes the layer with it
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- setLayerProperties (modified to handle text properties) ---
function setLayerProperties(args) {
    try {
        var compName = args.compName || "";
        var layerName = args.layerName || "";
        var layerIndex = args.layerIndex; 
        
        // General Properties
        var position = args.position; 
        var scale = args.scale; 
        var rotation = args.rotation; 
        var opacity = args.opacity; 
        var startTime = args.startTime; 
        var duration = args.duration; 

        // Text Specific Properties
        var textContent = args.text; // New: text content
        var fontFamily = args.fontFamily; // New: font family
        var fontSize = args.fontSize; // New: font size
        var fillColor = args.fillColor; // New: font color
        
        // Find the composition and layer. A compName that does not exist is an error (it used to
        // fall back to the active comp silently and change the wrong layer).
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);

        var warnings = [];
        var known = { compName: 1, compIndex: 1, layerName: 1, layerIndex: 1, position: 1, scale: 1, rotation: 1,
            opacity: 1, startTime: 1, duration: 1, text: 1, fontFamily: 1, fontSize: 1, fillColor: 1, enabled: 1,
            blendMode: 1, trackMatteType: 1, threeDLayer: 1, name: 1, locked: 1, outPoint: 1,
            inPoint: 1, motionBlur: 1, anchorPoint: 1, keepPosition: 1 };
        var wantsChange = false;
        for (var key in args) {
            if (!args.hasOwnProperty(key)) { continue; }
            if (!known[key]) { warnings.push("Unknown property '" + key + "' was ignored"); continue; }
            if (key !== "compName" && key !== "compIndex" && key !== "layerName" && key !== "layerIndex" && key !== "locked" &&
                args[key] !== undefined && args[key] !== null) { wantsChange = true; }
        }
        warnings = warnings.concat(mcpTakeLayerWarnings());

        var changedProperties = [];

        // A locked layer cannot be changed: unlock it first only when asked to
        if (layer.locked) {
            if (args.locked === false) {
                layer.locked = false;
                changedProperties.push("locked");
            } else if (wantsChange) {
                throw new Error("Layer '" + layer.name + "' is locked. Pass locked: false to unlock it (add the changes in the same call).");
            }
        }
        var textDocumentChanged = false;
        var textProp = null;
        var textDocument = null;

        // --- Text Property Handling ---
        if (layer instanceof TextLayer && (textContent !== undefined || fontFamily !== undefined || fontSize !== undefined || fillColor !== undefined)) {
            var sourceTextProp = layer.property("Source Text");
            if (sourceTextProp && sourceTextProp.value) {
                var currentTextDocument = sourceTextProp.value; // Get the current value
                var updated = false;

                if (textContent !== undefined && textContent !== null && currentTextDocument.text !== textContent) {
                    currentTextDocument.text = textContent;
                    changedProperties.push("text");
                    updated = true;
                }
                if (fontFamily !== undefined && fontFamily !== null && currentTextDocument.font !== fontFamily) {
                    // Add basic validation/logging for font existence if needed
                    // try { app.fonts.findFont(fontFamily); } catch (e) { logToPanel("Warning: Font '"+fontFamily+"' might not be installed."); }
                    currentTextDocument.font = fontFamily;
                    changedProperties.push("fontFamily");
                    updated = true;
                }
                if (fontSize !== undefined && fontSize !== null && currentTextDocument.fontSize !== fontSize) {
                    currentTextDocument.fontSize = fontSize;
                    changedProperties.push("fontSize");
                    updated = true;
                }
                // Comparing colors needs care due to potential floating point inaccuracies if set via UI
                // Simple comparison for now
                if (fillColor !== undefined && fillColor !== null && 
                    (currentTextDocument.fillColor[0] !== fillColor[0] || 
                     currentTextDocument.fillColor[1] !== fillColor[1] || 
                     currentTextDocument.fillColor[2] !== fillColor[2])) {
                    currentTextDocument.fillColor = fillColor;
                    changedProperties.push("fillColor");
                    updated = true;
                }

                // Only set the value if something actually changed
                if (updated) {
                    try {
                        sourceTextProp.setValue(currentTextDocument);
                        logToPanel("Applied changes to Text Document for layer: " + layer.name);
                    } catch (e) {
                        logToPanel("ERROR applying Text Document changes: " + e.toString());
                        // Decide if we should throw or just log the error for text properties
                        // For now, just log, other properties might still succeed
                    }
                }
                 // Store the potentially updated document for the return value
                 textDocument = currentTextDocument; 

            } else {
                logToPanel("Warning: Could not access Source Text property for layer: " + layer.name);
            }
        }

        // --- Enabled/Visible ---
        var enabled = args.enabled;
        if (enabled !== undefined && enabled !== null) { layer.enabled = !!enabled; changedProperties.push("enabled"); }

        // --- Blend Mode ---
        var blendMode = args.blendMode;
        if (blendMode !== undefined && blendMode !== null) {
            var modes = {
                "normal": BlendingMode.NORMAL,
                "add": BlendingMode.ADD,
                "multiply": BlendingMode.MULTIPLY,
                "screen": BlendingMode.SCREEN,
                "overlay": BlendingMode.OVERLAY,
                "softLight": BlendingMode.SOFT_LIGHT,
                "hardLight": BlendingMode.HARD_LIGHT,
                "colorDodge": BlendingMode.COLOR_DODGE,
                "colorBurn": BlendingMode.COLOR_BURN,
                "darken": BlendingMode.DARKEN,
                "lighten": BlendingMode.LIGHTEN,
                "difference": BlendingMode.DIFFERENCE,
                "exclusion": BlendingMode.EXCLUSION,
                "hue": BlendingMode.HUE,
                "saturation": BlendingMode.SATURATION,
                "color": BlendingMode.COLOR,
                "luminosity": BlendingMode.LUMINOSITY
            };
            if (modes[blendMode] !== undefined) {
                layer.blendingMode = modes[blendMode];
                changedProperties.push("blendMode");
            } else {
                warnings.push("Unknown blendMode '" + blendMode + "' was ignored (use set-blending-mode for the full list)");
            }
        }

        // --- Track Matte ---
        var trackMatteType = args.trackMatteType;
        if (trackMatteType !== undefined && trackMatteType !== null) {
            // Values: "none", "alpha", "alphaInverted", "luma", "lumaInverted"
            var matteTypes = {
                "none": TrackMatteType.NO_TRACK_MATTE,
                "alpha": TrackMatteType.ALPHA,
                "alphaInverted": TrackMatteType.ALPHA_INVERTED,
                "luma": TrackMatteType.LUMA,
                "lumaInverted": TrackMatteType.LUMA_INVERTED
            };
            if (matteTypes[trackMatteType] !== undefined) {
                layer.trackMatteType = matteTypes[trackMatteType];
                changedProperties.push("trackMatteType");
            } else {
                warnings.push("Unknown trackMatteType '" + trackMatteType + "' was ignored");
            }
        }

        // --- General Property Handling ---
        var threeDLayer = args.threeDLayer;
        if (threeDLayer !== undefined && threeDLayer !== null) { layer.threeDLayer = !!threeDLayer; changedProperties.push("threeDLayer"); }
        if (args.motionBlur !== undefined && args.motionBlur !== null) {
            layer.motionBlur = !!args.motionBlur;
            changedProperties.push("motionBlur");
            if (args.motionBlur && !comp.motionBlur) { warnings.push("Motion blur is off for the composition, so it does not show yet; turn it on with set-composition-properties motionBlur: true"); }
        }
        if (position !== undefined && position !== null) {
            var posProp = layer.property("Position");
            if (posProp.numKeys > 0) { while (posProp.numKeys > 0) { posProp.removeKey(1); } }
            posProp.setValue(position);
            changedProperties.push("position");
        }
        if (scale !== undefined && scale !== null) { layer.property("Scale").setValue(scale); changedProperties.push("scale"); }
        if (rotation !== undefined && rotation !== null) {
            if (layer.threeDLayer) { 
                // For 3D layers, Z rotation is often what's intended by a single value
                layer.property("Z Rotation").setValue(rotation);
            } else { 
                layer.property("Rotation").setValue(rotation); 
            }
            changedProperties.push("rotation");
        }
        // After scale and rotation, which decide how far the layer has to move to stay in place
        if (args.anchorPoint !== undefined && args.anchorPoint !== null) {
            mcpSetAnchor(layer, args.anchorPoint, args.keepPosition !== false && (position === undefined || position === null), comp.time);
            changedProperties.push("anchorPoint");
        }
        if (opacity !== undefined && opacity !== null) { layer.property("Opacity").setValue(opacity); changedProperties.push("opacity"); }
        if (startTime !== undefined && startTime !== null) { layer.startTime = startTime; changedProperties.push("startTime"); }
        if (args.inPoint !== undefined && args.inPoint !== null) {
            var keepOut = layer.outPoint; // After Effects moves the out point along with the in point
            var newOut = (args.outPoint !== undefined && args.outPoint !== null) ? args.outPoint :
                (duration > 0 ? ((startTime !== undefined && startTime !== null) ? startTime : layer.startTime) + duration : keepOut);
            if (args.inPoint >= newOut) { throw new Error("inPoint " + args.inPoint + " is not before the out point " + mcpRound(newOut)); }
            layer.inPoint = args.inPoint;
            layer.outPoint = keepOut;
            if (Math.abs(layer.inPoint - args.inPoint) > 0.0005) { warnings.push("The layer starts at " + mcpRound(layer.inPoint) + "s: its source has nothing earlier"); }
            changedProperties.push("inPoint");
        }
        if (duration !== undefined && duration !== null && duration > 0) {
            var actualStartTime = (startTime !== undefined && startTime !== null) ? startTime : layer.startTime;
            layer.outPoint = actualStartTime + duration;
            changedProperties.push("duration");
        }
        if (args.outPoint !== undefined && args.outPoint !== null) {
            if (duration !== undefined && duration !== null) { warnings.push("Both duration and outPoint given; outPoint wins"); }
            layer.outPoint = args.outPoint;
            changedProperties.push("outPoint");
        }

        // --- Name ---
        if (args.name !== undefined && args.name !== null) {
            var newName = String(args.name);
            if (newName === "") { throw new Error("name cannot be empty"); }
            if (layer.name !== newName) { layer.name = newName; changedProperties.push("name"); }
        }

        // --- Lock last, after all other changes ---
        if (args.locked === true && !layer.locked) {
            layer.locked = true;
            changedProperties.push("locked");
        }

        // Return success with updated layer details (including text if changed)
        var returnLayerInfo = {
            name: layer.name,
            index: layer.index,
            threeDLayer: layer.threeDLayer,
            position: layer.property("Position").value,
            scale: layer.property("Scale").value,
            rotation: layer.threeDLayer ? layer.property("Z Rotation").value : layer.property("Rotation").value, // Return appropriate rotation
            opacity: layer.property("Opacity").value,
            inPoint: layer.inPoint,
            outPoint: layer.outPoint,
            enabled: layer.enabled,
            locked: layer.locked,
            motionBlur: layer.motionBlur,
            anchorPoint: layer.property("Anchor Point") ? layer.property("Anchor Point").value : null,
            changedProperties: changedProperties
        };
        // Add text properties to the return object if it was a text layer
        if (layer instanceof TextLayer && textDocument) {
            returnLayerInfo.text = textDocument.text;
            returnLayerInfo.fontFamily = textDocument.font;
            returnLayerInfo.fontSize = textDocument.fontSize;
            returnLayerInfo.fillColor = textDocument.fillColor;
        }

        // *** ADDED LOGGING HERE ***
        logToPanel("Final check before return:");
        logToPanel("  Changed Properties: " + changedProperties.join(", "));
        logToPanel("  Return Layer Info Font: " + (returnLayerInfo.fontFamily || "N/A")); 
        logToPanel("  TextDocument Font: " + (textDocument ? textDocument.font : "N/A"));

        warnings = warnings.concat(mcpTakeLayerWarnings());
        return JSON.stringify({
            status: "success",
            message: changedProperties.length ? "Layer properties updated successfully" : "Nothing changed",
            layer: returnLayerInfo,
            warnings: warnings
        }, null, 2);
    } catch (error) {
        // Error handling remains similar, but add more specific checks if needed
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- batchSetLayerProperties: apply properties to multiple layers in one call ---
function batchSetLayerProperties(args) {
    // Each operation goes through setLayerProperties, so both share the same rules: a compName that
    // does not exist is an error (no silent fall back to the active comp), locked layers, name,
    // warnings for unknown fields and duplicate layer names.
    try {
        var operations = args.operations;
        if (!operations || !operations.length) {
            throw new Error("No operations provided. Pass an array of {layerIndex or layerName, ...properties}");
        }
        var comp = mcpFindComp(args);

        var results = [];
        var failed = 0;
        for (var o = 0; o < operations.length; o++) {
            var op = operations[o] || {};
            var opArgs = {};
            for (var k in op) {
                if (op.hasOwnProperty(k) && k !== "compName" && k !== "compIndex") { opArgs[k] = op[k]; }
            }
            opArgs.compIndex = null;
            opArgs.compName = comp.name;
            // Several comps can share a name: point at this exact comp through its project index
            for (var pi = 1; pi <= app.project.numItems; pi++) {
                if (app.project.item(pi) === comp) { opArgs.compIndex = pi; break; }
            }
            var parsed;
            try { parsed = JSON.parse(setLayerProperties(opArgs)); } catch (eP) { parsed = { status: "error", message: eP.toString() }; }
            var item = { operation: o + 1, layerIndex: op.layerIndex, layerName: op.layerName, status: parsed.status };
            if (parsed.status === "error") {
                failed++;
                item.message = parsed.message;
            } else {
                item.layerIndex = parsed.layer.index;
                item.name = parsed.layer.name;
                item.changedProperties = parsed.layer.changedProperties;
                item.layer = parsed.layer;
                var kept = (parsed.warnings || []).slice(0);
                if (op.compName || op.compIndex) { kept.push("compName/compIndex inside an operation is ignored; the batch uses '" + comp.name + "'"); }
                if (kept.length) { item.warnings = kept; }
            }
            results.push(item);
        }

        return JSON.stringify({
            status: failed ? "error" : "success",
            message: "Ran " + operations.length + " operation(s) on '" + comp.name + "', " + failed + " failed",
            results: results
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

/**
 * Sets a keyframe for a specific property on a layer.
 * Indices are 1-based for After Effects collections.
 * @param {number} compIndex - The index of the composition (1-based).
 * @param {number} layerIndex - The index of the layer within the composition (1-based).
 * @param {string} propertyName - The name of the property (e.g., "Position", "Scale", "Rotation", "Opacity").
 * @param {number} timeInSeconds - The time (in seconds) for the keyframe.
 * @param {any} value - The value for the keyframe (e.g., [x, y] for Position, [w, h] for Scale, angle for Rotation, percentage for Opacity).
 * @returns {string} JSON string indicating success or error.
 */
function setLayerKeyframe(args) {
    try {
        // compName/compIndex (default the active comp) and layerName/layerIndex
        var propertyName = args.propertyName, timeInSeconds = args.timeInSeconds, value = args.value;
        var comp, layer;
        try {
            comp = mcpFindComp(args);
            layer = mcpFindLayer(comp, args);
        } catch (eFind) {
            return JSON.stringify({ success: false, message: eFind.toString() });
        }

        var transformGroup = layer.property("Transform");
        if (!transformGroup) {
             return JSON.stringify({ success: false, message: "Transform properties not found for layer '" + layer.name + "' (type: " + layer.matchName + ")." });
        }

        var property = (propertyName.indexOf("/") !== -1) ? mcpFindProperty(layer, propertyName) : transformGroup.property(propertyName);
        if (!property) {
            // Check other common property groups if not in Transform
             if (layer.property("Effects") && layer.property("Effects").property(propertyName)) {
                 property = layer.property("Effects").property(propertyName);
             } else if (layer.property("Text") && layer.property("Text").property(propertyName)) {
                 property = layer.property("Text").property(propertyName);
            } // Add more groups if needed (e.g., Masks, Shapes)

            if (!property) {
                 return JSON.stringify({ success: false, message: "Property '" + propertyName + "' not found on layer '" + layer.name + "'." });
            }
        }


        // Ensure the property can be keyframed
        if (!property.canVaryOverTime) {
             return JSON.stringify({ success: false, message: "Property '" + propertyName + "' cannot be keyframed." });
        }



        // A plain string on Source Text would replace the whole TextDocument with a single style:
        // change only the text of the value at that time and keep its character styles
        value = mcpKeyValue(property, value, timeInSeconds);
        property.setValueAtTime(timeInSeconds, value);
        if (timeInSeconds < 0 || timeInSeconds >= comp.duration) {
            mcpAddLayerWarning("The keyframe at " + timeInSeconds + "s is outside the composition (0 - " + mcpRound(comp.duration) + "s)");
        }
        if (property.expressionEnabled && property.expression) {
            mcpAddLayerWarning("'" + propertyName + "' has an active expression, which can override this keyframe. Remove it with set-expression and an empty expression.");
        }

        return JSON.stringify({ success: true, message: "Keyframe set for '" + propertyName + "' on layer '" + layer.name + "' at " + timeInSeconds + "s." });
    } catch (e) {
        return JSON.stringify({ success: false, message: "Error setting keyframe: " + e.toString() + " (Line: " + e.line + ")" });
    }
}


/**
 * Sets an expression for a specific property on a layer.
 * @param {number} compIndex - The index of the composition (1-based).
 * @param {number} layerIndex - The index of the layer within the composition (1-based).
 * @param {string} propertyName - The name of the property (e.g., "Position", "Scale", "Rotation", "Opacity").
 * @param {string} expressionString - The JavaScript expression string. Use "" to remove expression.
 * @returns {string} JSON string indicating success or error.
 */
function setLayerExpression(args) {
    try {
        // compName/compIndex (default the active comp) and layerName/layerIndex
        var propertyName = args.propertyName, expressionString = args.expressionString;
        var comp, layer;
        try {
            comp = mcpFindComp(args);
            layer = mcpFindLayer(comp, args);
        } catch (eFind) {
            return JSON.stringify({ success: false, message: eFind.toString() });
        }

        var transformGroup = layer.property("Transform");
         if (!transformGroup) {
             // Allow expressions on non-transformable layers if property exists elsewhere
             // return JSON.stringify({ success: false, message: "Transform properties not found for layer '" + layer.name + "' (type: " + layer.matchName + ")." });
        }

        var property = transformGroup ? transformGroup.property(propertyName) : null;
         if (!property) {
            // Check other common property groups if not in Transform
             if (layer.property("Effects") && layer.property("Effects").property(propertyName)) {
                 property = layer.property("Effects").property(propertyName);
             } else if (layer.property("Text") && layer.property("Text").property(propertyName)) {
                 property = layer.property("Text").property(propertyName);
             }

            // Search inside individual effects for sub-properties
            if (!property && layer.property("Effects")) {
                var effects = layer.property("Effects");
                for (var ei = 1; ei <= effects.numProperties; ei++) {
                    var eff = effects.property(ei);
                    try {
                        var subProp = eff.property(propertyName);
                        if (subProp) { property = subProp; break; }
                    } catch (e2) {}
                }
            }

            if (!property) {
                 return JSON.stringify({ success: false, message: "Property '" + propertyName + "' not found on layer '" + layer.name + "'." });
            }
        }

        if (!property.canSetExpression) {
            return JSON.stringify({ success: false, message: "Property '" + propertyName + "' does not support expressions." });
        }

        property.expression = expressionString;

        var action = expressionString === "" ? "removed" : "set";
        return JSON.stringify({ success: true, message: "Expression " + action + " for '" + propertyName + "' on layer '" + layer.name + "'." });
    } catch (e) {
        return JSON.stringify({ success: false, message: "Error setting expression: " + e.toString() + " (Line: " + e.line + ")" });
    }
}

// Remember which layers, properties and keyframes are selected in a comp, to put them back after a command that
// changes the selection (addSolid selects the new layer, applyPreset needs its target selected).
function mcpSaveSelection(comp) {
    var saved = { layers: [], props: [] };
    try {
        var sl = comp.selectedLayers, sp = comp.selectedProperties, i;
        for (i = 0; i < sl.length; i++) { saved.layers.push(sl[i]); }
        for (i = 0; i < sp.length; i++) {
            var keys = null;
            try { if (sp[i].propertyType === PropertyType.PROPERTY && sp[i].selectedKeys.length) { keys = sp[i].selectedKeys; } } catch (eK) {}
            saved.props.push({ prop: sp[i], keys: keys });
        }
    } catch (e) {}
    return saved;
}
function mcpDeselectAll(comp) {
    for (var i = 1; i <= comp.numLayers; i++) { if (comp.layer(i).selected) { comp.layer(i).selected = false; } }
}
function mcpRestoreSelection(comp, saved) {
    try { mcpDeselectAll(comp); } catch (e) {}
    var i, k;
    for (i = 0; i < saved.layers.length; i++) { try { saved.layers[i].selected = true; } catch (e1) {} }
    // a property that no longer exists (or was renumbered) is skipped
    for (i = 0; i < saved.props.length; i++) {
        try {
            var p = saved.props[i];
            if (p.keys) { for (k = 0; k < p.keys.length; k++) { p.prop.setSelectedAtKey(p.keys[k], true); } }
            else { p.prop.selected = true; }
        } catch (e2) {}
    }
}

// Apply a .ffx to one layer. AVLayer.applyPreset goes to the SELECTED layers, whatever layer it is called on, so the
// target is selected for the call and the old selection comes back afterwards. Returns the names of the new effects.
function mcpApplyPreset(comp, layer, presetFile) {
    var saved = mcpSaveSelection(comp), locked = layer.locked, i;
    function effectCount(l) { var fx = l.property("ADBE Effect Parade"); return fx ? fx.numProperties : 0; }
    var before = effectCount(layer);
    try {
        if (locked) { layer.locked = false; }
        mcpDeselectAll(comp);
        layer.selected = true;
        layer.applyPreset(presetFile);
        var fx = layer.property("ADBE Effect Parade"), added = [];
        for (i = before + 1; fx && i <= fx.numProperties; i++) { added.push(fx.property(i).name); }
        return added;
    } finally {
        mcpRestoreSelection(comp, saved);
        if (locked) { try { layer.locked = true; } catch (eL) {} }
    }
}

// --- applyEffect (from applyEffect.jsx) ---
function applyEffect(args) {
    try {
        // Extract parameters
        var effectName = args.effectName; // Name of the effect to apply
        var effectMatchName = args.effectMatchName; // After Effects internal name (more reliable)
        var effectCategory = args.effectCategory || ""; // Optional category for filtering
        var presetPath = args.presetPath; // Optional path to an effect preset
        var effectSettings = args.effectSettings || {}; // Optional effect parameters
        
        if (!effectName && !effectMatchName && !presetPath) {
            throw new Error("You must specify either effectName, effectMatchName, or presetPath");
        }
        
        // compName/compIndex (default the active comp) and layerName/layerIndex
        var comp = mcpFindComp(args);
        if ((args.layerIndex === undefined || args.layerIndex === null) && !args.layerName) {
            throw new Error("layerIndex or layerName is required");
        }
        var layer = mcpFindLayer(comp, args);
        
        var effectResult;
        
        // Apply preset if a path is provided
        if (presetPath) {
            var presetFile = new File(presetPath);
            if (!presetFile.exists) {
                throw new Error("Effect preset file not found: " + presetPath);
            }
            
            // Apply the preset to the layer
            var addedEffects = mcpApplyPreset(comp, layer, presetFile);
            effectResult = {
                type: "preset",
                name: presetPath.split('/').pop().split('\\').pop(),
                applied: true,
                effectsAdded: addedEffects
            };
        }
        // Apply effect by match name (more reliable method)
        else if (effectMatchName) {
            var effect = layer.Effects.addProperty(effectMatchName);
            effectResult = {
                type: "effect",
                name: effect.name,
                matchName: effect.matchName,
                index: effect.propertyIndex
            };
            
            // Apply settings if provided
            applyEffectSettings(effect, effectSettings);
        }
        // Apply effect by display name
        else {
            // Get the effect from the Effect menu
            var effect = layer.Effects.addProperty(effectName);
            effectResult = {
                type: "effect",
                name: effect.name,
                matchName: effect.matchName,
                index: effect.propertyIndex
            };
            
            // Apply settings if provided
            applyEffectSettings(effect, effectSettings);
        }
        
        return JSON.stringify({
            status: "success",
            message: "Effect applied successfully",
            effect: effectResult,
            layer: {
                name: layer.name,
                index: layer.index
            },
            composition: {
                name: comp.name,
                index: mcpCompItemIndex(comp)
            }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

// Helper function to apply effect settings. A setting that does not exist or cannot be set becomes a warning in the result.
function applyEffectSettings(effect, settings) {
    if (!settings) { return; }
    for (var propName in settings) {
        if (!settings.hasOwnProperty(propName)) { continue; }
        var property = null;
        try { property = effect.property(propName); } catch (e) {}
        if (!property || !property.setValue) {
            var names = [];
            for (var i = 1; i <= effect.numProperties; i++) {
                var p = effect.property(i);
                if (p.propertyType === PropertyType.PROPERTY && p.name) { names.push(p.name); }
            }
            mcpAddLayerWarning("'" + effect.name + "' has no setting '" + propName + "'; it was ignored. Settings: " + names.join(", "));
            continue;
        }
        try {
            property.setValue(settings[propName]);
        } catch (e2) {
            mcpAddLayerWarning("'" + effect.name + "' setting '" + propName + "' was not changed: " + e2.toString());
        }
    }
}

// --- applyEffectTemplate (from applyEffectTemplate.jsx) ---
function applyEffectTemplate(args) {
    var layer = null, addedIndices = []; // effects to remove again when a later one fails
    try {
        // Extract parameters
        var templateName = args.templateName; // Name of the template to apply
        var customSettings = args.customSettings || {}; // Optional customizations
        
        if (!templateName) {
            throw new Error("You must specify a templateName");
        }
        
        // compName/compIndex (default the active comp) and layerName/layerIndex
        var comp = mcpFindComp(args);
        if ((args.layerIndex === undefined || args.layerIndex === null) && !args.layerName) {
            throw new Error("layerIndex or layerName is required");
        }
        layer = mcpFindLayer(comp, args);
        
        // A custom setting (0 counts too) or the template's default
        var usedSettings = {};
        function custom(key, standard) {
            usedSettings[key] = true;
            return (customSettings[key] !== undefined && customSettings[key] !== null) ? customSettings[key] : standard;
        }
        // Glow Threshold and shadow Opacity show as percent in After Effects, but scripts read and write 0-255
        function percent(value) { return value * 255 / 100; }

        // Template definitions. Each one is a function, so that only the chosen one reads customSettings
        var templates = {
            // Blur effects
            "gaussian-blur": function () { return {
                effectMatchName: "ADBE Gaussian Blur 2",
                settings: {
                    "Blurriness": custom("blurriness", 20)
                }
            }; },
            "directional-blur": function () { return {
                effectMatchName: "ADBE Motion Blur", // = Directional Blur
                settings: {
                    "Direction": custom("direction", 0),
                    "Blur Length": custom("length", 10)
                }
            }; },
            
            // Color correction effects
            "color-balance": function () { return {
                effectMatchName: "ADBE Color Balance (HLS)",
                settings: {
                    "Hue": custom("hue", 0),
                    "Lightness": custom("lightness", 0),
                    "Saturation": custom("saturation", 0)
                }
            }; },
            "brightness-contrast": function () { return {
                effectMatchName: "ADBE Brightness & Contrast 2",
                settings: {
                    "Brightness": custom("brightness", 0),
                    "Contrast": custom("contrast", 0),
                    "ADBE Brightness & Contrast 2-0003": false // Use Legacy
                }
            }; },
            "curves": function () { return {
                effectMatchName: "ADBE CurvesCustom",
                settings: {},
                note: "A script cannot set the curve itself: the effect is neutral until you shape it in Effect Controls"
            }; },
            
            // Stylistic effects
            "glow": function () { return {
                effectMatchName: "ADBE Glo2",
                settings: {
                    "Glow Threshold": percent(custom("threshold", 50)),
                    "Glow Radius": custom("radius", 15),
                    "Glow Intensity": custom("intensity", 1)
                }
            }; },
            "drop-shadow": function () { return {
                effectMatchName: "ADBE Drop Shadow",
                settings: {
                    "Shadow Color": custom("color", [0, 0, 0, 1]),
                    "Opacity": percent(custom("opacity", 50)),
                    "Direction": custom("direction", 135),
                    "Distance": custom("distance", 10),
                    "Softness": custom("softness", 10)
                }
            }; },
            
            // Common effect chains
            "cinematic-look": function () { return {
                effects: [
                    {
                        effectMatchName: "ADBE Brightness & Contrast 2",
                        settings: { "Contrast": 15 }
                    },
                    {
                        effectMatchName: "ADBE Vibrance",
                        settings: {
                            "Vibrance": 15,
                            "Saturation": -5
                        }
                    }
                ]
            }; },
            "text-pop": function () { return {
                effects: [
                    {
                        effectMatchName: "ADBE Drop Shadow",
                        settings: {
                            "Shadow Color": [0, 0, 0, 1],
                            "Opacity": percent(75),
                            "Distance": 5,
                            "Softness": 10
                        }
                    },
                    {
                        effectMatchName: "ADBE Glo2",
                        settings: {
                            "Glow Threshold": percent(50),
                            "Glow Radius": 10,
                            "Glow Intensity": 1.5
                        }
                    }
                ]
            }; }
        };
        
        // Check if the requested template exists
        if (!templates.hasOwnProperty(templateName)) {
            var names = [];
            for (var t in templates) { if (templates.hasOwnProperty(t)) { names.push(t); } }
            var availableTemplates = names.join(", ");
            throw new Error("Template '" + templateName + "' not found. Available templates: " + availableTemplates);
        }
        var template = templates[templateName]();
        
        for (var key in customSettings) {
            if (customSettings.hasOwnProperty(key) && !usedSettings[key]) {
                var known = [];
                for (var u in usedSettings) { if (usedSettings.hasOwnProperty(u)) { known.push(u); } }
                mcpAddLayerWarning("Template '" + templateName + "' has no custom setting '" + key + "'; it was ignored. " +
                    (known.length ? "Settings: " + known.join(", ") : "It takes no custom settings"));
            }
        }

        var appliedEffects = [];
        var effectList = template.effects || [template];
        for (var i = 0; i < effectList.length; i++) {
            var effect = layer.Effects.addProperty(effectList[i].effectMatchName);
            addedIndices.push(effect.propertyIndex);
            applyEffectSettings(effect, effectList[i].settings);
            appliedEffects.push({
                name: effect.name,
                matchName: effect.matchName
            });
        }
        if (template.note) { mcpAddLayerWarning(template.note); }

        return JSON.stringify({
            status: "success",
            message: "Effect template '" + templateName + "' applied successfully",
            appliedEffects: appliedEffects,
            layer: {
                name: layer.name,
                index: layer.index
            },
            composition: {
                name: comp.name,
                index: mcpCompItemIndex(comp)
            }
        }, null, 2);
    } catch (error) {
        for (var x = addedIndices.length - 1; x >= 0; x--) {
            try { layer.property("ADBE Effect Parade").property(addedIndices[x]).remove(); } catch (eR) {}
        }
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

// --- End of Function Definitions ---

// --- Bridge test function to verify communication and effects application ---
function bridgeTestEffects(args) {
    try {
        var compIndex = (args && args.compIndex) ? args.compIndex : 1;
        var layerIndex = (args && args.layerIndex) ? args.layerIndex : 1;

        // Apply a light Gaussian Blur
        var blurRes = JSON.parse(applyEffect({
            compIndex: compIndex,
            layerIndex: layerIndex,
            effectMatchName: "ADBE Gaussian Blur 2",
            effectSettings: { "Blurriness": 5 }
        }));

        // Apply a simple drop shadow via template
        var shadowRes = JSON.parse(applyEffectTemplate({
            compIndex: compIndex,
            layerIndex: layerIndex,
            templateName: "drop-shadow"
        }));

        return JSON.stringify({
            status: "success",
            message: "Bridge test effects applied.",
            results: [blurRes, shadowRes]
        }, null, 2);
    } catch (e) {
        return JSON.stringify({ status: "error", message: e.toString() }, null, 2);
    }
}

// JSON polyfill for ExtendScript (when JSON is undefined)
if (typeof JSON === "undefined") {
    JSON = {};
}
if (typeof JSON.parse !== "function") {
    JSON.parse = function (text) {
        // Safe-ish fallback for trusted input (our own command file)
        return eval("(" + text + ")");
    };
}
if (typeof JSON.stringify !== "function") {
    (function () {
        function esc(str) {
            return (str + "")
                .replace(/\\/g, "\\\\")
                .replace(/"/g, '\\"')
                .replace(/\n/g, "\\n")
                .replace(/\r/g, "\\r")
                .replace(/\t/g, "\\t");
        }
        function toJSON(val) {
            if (val === null) return "null";
            var t = typeof val;
            if (t === "number" || t === "boolean") return String(val);
            if (t === "string") return '"' + esc(val) + '"';
            if (val instanceof Array) {
                var a = [];
                for (var i = 0; i < val.length; i++) a.push(toJSON(val[i]));
                return "[" + a.join(",") + "]";
            }
            if (t === "object") {
                var props = [];
                for (var k in val) {
                    if (val.hasOwnProperty(k) && typeof val[k] !== "function" && typeof val[k] !== "undefined") {
                        props.push('"' + esc(k) + '":' + toJSON(val[k]));
                    }
                }
                return "{" + props.join(",") + "}";
            }
            return "null";
        }
        JSON.stringify = function (value, _replacer, _space) {
            return toJSON(value);
        };
    })();
}

// Detect AE version (AE 2025 = version 25.x, AE 2026 = version 26.x)
var aeVersion = parseFloat(app.version);
var isAE2025OrLater = aeVersion >= 25.0;

// When opened from the Window menu, After Effects passes a dockable Panel as "this": build the UI
// there so it can be docked or kept as a background tab. Otherwise (File > Scripts > Run Script)
// fall back to a floating palette, which macOS keeps above other windows.
var mcpIsDocked = (typeof thisObj !== "undefined" && thisObj instanceof Panel);
var panel = mcpIsDocked ? thisObj : new Window("palette", "MCP Bridge Auto", undefined, { resizeable: true });
panel.orientation = "column";
panel.alignChildren = ["fill", "top"];
panel.spacing = mcpIsDocked ? 6 : 10;
panel.margins = mcpIsDocked ? 8 : 16;

// Status display
var statusText = panel.add("statictext", undefined, "Waiting for commands...");
statusText.alignment = ["fill", "top"];

// Add log area
var logPanel = panel.add("panel", undefined, "Command Log");
logPanel.orientation = "column";
logPanel.alignChildren = ["fill", "fill"];
var logText = logPanel.add("edittext", undefined, "", {multiline: true, readonly: true});
logText.preferredSize.height = mcpIsDocked ? 120 : 200;

// Auto-run checkbox
var autoRunCheckbox = panel.add("checkbox", undefined, "Auto-run commands");
autoRunCheckbox.value = true;

// Check interval (ms): how often the panel looks for a new command. Short = fast tools; the check is
// only a small file read. Can be changed without reinstalling with aeMcpBridge.setInterval(ms), which
// is saved in After Effects' settings.
var MCP_DEFAULT_INTERVAL = 250;
var checkInterval = MCP_DEFAULT_INTERVAL;
try {
    if (app.settings.haveSetting("aeMcpBridge", "checkInterval")) {
        var savedInterval = parseInt(app.settings.getSetting("aeMcpBridge", "checkInterval"), 10);
        if (savedInterval >= 50 && savedInterval <= 5000) { checkInterval = savedInterval; }
    }
} catch (eSet) {}

// Command file path - use Documents folder for reliable access
function getCommandFilePath() {
    var userFolder = Folder.myDocuments;
    var bridgeFolder = new Folder(userFolder.fsName + "/ae-mcp-bridge");
    if (!bridgeFolder.exists) {
        bridgeFolder.create();
    }
    return bridgeFolder.fsName + "/ae_command.json";
}

// Result file path - use Documents folder for reliable access
function getResultFilePath() {
    var userFolder = Folder.myDocuments;
    var bridgeFolder = new Folder(userFolder.fsName + "/ae-mcp-bridge");
    if (!bridgeFolder.exists) {
        bridgeFolder.create();
    }
    return bridgeFolder.fsName + "/ae_mcp_result.json";
}

// --- setCompositionProperties: set duration, frameRate, etc. on active or named comp ---
function setCompositionProperties(args) {
    try {
        // Unknown options are an error instead of being ignored
        var known = { compName: 1, compIndex: 1, name: 1, width: 1, height: 1, pixelAspect: 1, duration: 1, frameRate: 1,
            backgroundColor: 1, workAreaStart: 1, workAreaDuration: 1, workAreaEnd: 1, motionBlur: 1, frameBlending: 1 };
        var unknown = [];
        for (var key in args) { if (args.hasOwnProperty(key) && !known[key]) { unknown.push(key); } }
        if (unknown.length) {
            var names = [];
            for (var kn in known) { if (kn !== "compName" && kn !== "compIndex") { names.push(kn); } }
            throw new Error("Unknown option(s): " + unknown.join(", ") + ". Known: " + names.join(", "));
        }
        function has(k) { return args[k] !== undefined && args[k] !== null; }

        // A compName that does not exist is an error (no silent fall back to the active comp)
        var comp = mcpFindComp(args);

        // Check everything before changing anything
        if (has("name") && !String(args.name).length) { throw new Error("name cannot be empty"); }
        var w = has("width") ? Math.round(args.width) : comp.width;
        var h = has("height") ? Math.round(args.height) : comp.height;
        if (w < 4 || w > 30000 || h < 4 || h > 30000) { throw new Error("width and height must be 4 - 30000"); }
        if (has("pixelAspect") && (args.pixelAspect < 0.01 || args.pixelAspect > 100)) { throw new Error("pixelAspect must be 0.01 - 100"); }
        if (has("frameRate") && (args.frameRate < 1 || args.frameRate > 999)) { throw new Error("frameRate must be 1 - 999"); }
        var newDuration = has("duration") ? args.duration : comp.duration;
        if (newDuration <= 0 || newDuration > 10800) { throw new Error("duration must be more than 0 and at most 10800 seconds"); }
        var bg = null;
        if (has("backgroundColor")) {
            var c = args.backgroundColor;
            bg = (c instanceof Array) ? mcpColor(c, "backgroundColor") : mcpColor([c.r, c.g, c.b], "backgroundColor");
        }
        var setWorkArea = has("workAreaStart") || has("workAreaDuration") || has("workAreaEnd");
        var waStart = comp.workAreaStart, waDuration = comp.workAreaDuration;
        if (setWorkArea) {
            if (has("workAreaDuration") && has("workAreaEnd")) { throw new Error("Give workAreaDuration or workAreaEnd, not both"); }
            var oldEnd = comp.workAreaStart + comp.workAreaDuration;
            if (has("workAreaStart")) { waStart = args.workAreaStart; }
            if (has("workAreaDuration")) { waDuration = args.workAreaDuration; }
            else if (has("workAreaEnd")) { waDuration = args.workAreaEnd - waStart; }
            else { waDuration = Math.min(oldEnd, newDuration) - waStart; } // only the start moved: keep the end
            if (waStart < 0 || waDuration <= 0 || waStart + waDuration > newDuration + 0.0001) {
                throw new Error("Work area " + mcpRound(waStart) + "s - " + mcpRound(waStart + waDuration) + "s does not fit the composition (0 - " + mcpRound(newDuration) + "s)");
            }
        }

        var changed = [];
        if (has("name")) { comp.name = String(args.name); changed.push("name"); }
        if (has("width") || has("height")) { comp.width = w; comp.height = h; changed.push("dimensions"); }
        if (has("pixelAspect")) { comp.pixelAspect = args.pixelAspect; changed.push("pixelAspect"); }
        if (has("frameRate")) { comp.frameRate = args.frameRate; changed.push("frameRate"); }
        if (has("duration")) { comp.duration = args.duration; changed.push("duration"); }
        if (bg) { comp.bgColor = bg; changed.push("backgroundColor"); }
        if (setWorkArea) {
            // Set the start first with a duration that fits, then the real duration
            comp.workAreaDuration = Math.min(comp.workAreaDuration, comp.duration - waStart);
            comp.workAreaStart = waStart;
            comp.workAreaDuration = waDuration;
            changed.push("workArea");
        }
        if (has("motionBlur")) { comp.motionBlur = !!args.motionBlur; changed.push("motionBlur"); }
        if (has("frameBlending")) { comp.frameBlending = !!args.frameBlending; changed.push("frameBlending"); }

        return JSON.stringify({
            status: "success",
            message: changed.length ? "Changed: " + changed.join(", ") : "Nothing to change (give at least one option)",
            composition: {
                name: comp.name, width: comp.width, height: comp.height, pixelAspect: comp.pixelAspect,
                duration: mcpRound(comp.duration), frameRate: comp.frameRate,
                backgroundColor: [mcpRound(comp.bgColor[0]), mcpRound(comp.bgColor[1]), mcpRound(comp.bgColor[2])],
                workAreaStart: mcpRound(comp.workAreaStart), workAreaEnd: mcpRound(comp.workAreaStart + comp.workAreaDuration),
                motionBlur: comp.motionBlur, frameBlending: comp.frameBlending
            },
            changedProperties: changed
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// Functions for each script type
function getProjectInfo() {
    var project = app.project;
    var result = {
        projectName: project.file ? project.file.name : "Untitled Project",
        path: project.file ? project.file.fsName : "",
        numItems: project.numItems,
        bitsPerChannel: project.bitsPerChannel,
        timeMode: project.timeDisplayType === TimeDisplayType.FRAMES ? "Frames" : "Timecode",
        items: []
    };

    // Count item types
    var countByType = {
        compositions: 0,
        footage: 0,
        folders: 0,
        solids: 0
    };

    // Get item information (limited for performance)
    for (var i = 1; i <= Math.min(project.numItems, 50); i++) {
        var item = project.item(i);
        var itemType = "";
        
        if (item instanceof CompItem) {
            itemType = "Composition";
            countByType.compositions++;
        } else if (item instanceof FolderItem) {
            itemType = "Folder";
            countByType.folders++;
        } else if (item instanceof FootageItem) {
            if (item.mainSource instanceof SolidSource) {
                itemType = "Solid";
                countByType.solids++;
            } else {
                itemType = "Footage";
                countByType.footage++;
            }
        }
        
        result.items.push({
            id: item.id,
            name: item.name,
            type: itemType
        });
    }
    
    result.itemCounts = countByType;

    // Include active composition metadata if available
    if (app.project.activeItem instanceof CompItem) {
        var ac = app.project.activeItem;
        result.activeComp = {
            id: ac.id,
            name: ac.name,
            width: ac.width,
            height: ac.height,
            duration: ac.duration,
            frameRate: ac.frameRate,
            numLayers: ac.numLayers
        };
    }

    return JSON.stringify(result, null, 2);
}

function listCompositions() {
    var project = app.project;
    var result = {
        compositions: []
    };
    
    // Loop through items in the project
    for (var i = 1; i <= project.numItems; i++) {
        var item = project.item(i);
        
        // Check if the item is a composition
        if (item instanceof CompItem) {
            result.compositions.push({
                id: item.id,
                name: item.name,
                duration: item.duration,
                frameRate: item.frameRate,
                width: item.width,
                height: item.height,
                numLayers: item.numLayers
            });
        }
    }
    
    return JSON.stringify(result, null, 2);
}

// --- getLayerInfo: list the layers of a composition (compName/compIndex, default the active one) ---
function getLayerInfo(args) {
    try {
        args = args || {};
        var comp = mcpFindComp(args);
        var layers = [];
        for (var i = 1; i <= comp.numLayers; i++) {
            var layer = comp.layer(i);
            var info = {
                index: layer.index,
                name: layer.name,
                kind: mcpLayerKind(layer),
                enabled: layer.enabled,
                locked: layer.locked,
                threeDLayer: layer.threeDLayer,
                position: null,
                startTime: mcpRound(layer.startTime),
                inPoint: mcpRound(layer.inPoint),
                outPoint: mcpRound(layer.outPoint)
            };
            try { info.position = mcpPlainValue(layer.property("ADBE Transform Group").property("ADBE Position").value); } catch (eP) {}
            if (layer.parent) { info.parent = layer.parent.name + " (" + layer.parent.index + ")"; }
            try { if (layer.source instanceof CompItem) { info.source = layer.source.name; } } catch (eS) {}
            try { if (layer.isTrackMatte) { info.isTrackMatte = true; } } catch (eM) {}
            try { if (layer.shy) { info.shy = true; } } catch (eY) {}
            try { if (layer.solo) { info.solo = true; } } catch (eO) {}
            layers.push(info);
        }
        return JSON.stringify({
            status: "success",
            composition: { name: comp.name, id: comp.id, width: comp.width, height: comp.height, duration: mcpRound(comp.duration), frameRate: comp.frameRate, numLayers: comp.numLayers, isActive: app.project.activeItem === comp },
            layers: layers
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// ===================== Added features (Claude) =====================

// Find a composition by compIndex (1-based project item index), compName, or fall back to the active comp
// Index of a comp in the project panel (as compIndex expects), or null
function mcpCompItemIndex(comp) {
    for (var i = 1; i <= app.project.numItems; i++) { if (app.project.item(i) === comp) { return i; } }
    return null;
}

function mcpFindComp(args) {
    if (args.compIndex !== undefined && args.compIndex !== null) {
        var byIndex = app.project.item(args.compIndex);
        if (byIndex && byIndex instanceof CompItem) { return byIndex; }
        throw new Error("Composition not found at index " + args.compIndex);
    }
    if (args.compName) {
        var first = null, firstIndex = 0, count = 0;
        for (var i = 1; i <= app.project.numItems; i++) {
            var item = app.project.item(i);
            if (item instanceof CompItem && item.name === args.compName) { count++; if (!first) { first = item; firstIndex = i; } }
        }
        if (!first) { throw new Error("No composition found with name '" + args.compName + "'"); }
        if (count > 1) {
            mcpAddLayerWarning(count + " compositions are named '" + args.compName + "'; used the first one (compIndex " + firstIndex +
                "). Use compIndex to pick another.");
        }
        return first;
    }
    if (app.project.activeItem instanceof CompItem) { return app.project.activeItem; }
    throw new Error("No composition specified and no active composition");
}

// Find a layer by layerIndex or layerName
function mcpFindLayer(comp, args) {
    if (args.layerIndex !== undefined && args.layerIndex !== null) {
        if (args.layerIndex > 0 && args.layerIndex <= comp.numLayers) { return comp.layer(args.layerIndex); }
        throw new Error("Layer index out of bounds: " + args.layerIndex);
    }
    if (args.layerName) {
        var first = null, count = 0;
        for (var j = 1; j <= comp.numLayers; j++) {
            if (comp.layer(j).name === args.layerName) { count++; if (!first) { first = comp.layer(j); } }
        }
        if (!first) { throw new Error("Layer not found: " + args.layerName); }
        if (count > 1) {
            mcpAddLayerWarning(count + " layers in '" + comp.name + "' are named '" + args.layerName +
                "'; used the first one (index " + first.index + "). Use layerIndex to pick another.");
        }
        return first;
    }
    throw new Error("Specify layerIndex or layerName");
}

// Warnings collected while finding layers by name (e.g. several layers with the same name).
// dispatchCommand adds them to the command's result; setLayerProperties takes them itself so
// batchSetLayerProperties can report them per operation.
var mcpLayerWarnings = [];
function mcpAddLayerWarning(text) {
    for (var i = 0; i < mcpLayerWarnings.length; i++) { if (mcpLayerWarnings[i] === text) { return; } }
    mcpLayerWarnings.push(text);
}
function mcpTakeLayerWarnings() {
    var w = mcpLayerWarnings;
    mcpLayerWarnings = [];
    return w;
}
// Add warnings to a JSON result string (into its "warnings" array)
function mcpAddWarnings(resultString, warnings) {
    if (!warnings || !warnings.length) { return resultString; }
    try {
        var o = JSON.parse(resultString);
        if (!(o.warnings instanceof Array)) { o.warnings = (o.warnings !== undefined && o.warnings !== null) ? [String(o.warnings)] : []; }
        for (var i = 0; i < warnings.length; i++) {
            var dup = false;
            for (var k = 0; k < o.warnings.length; k++) { if (o.warnings[k] === warnings[i]) { dup = true; break; } }
            if (!dup) { o.warnings.push(warnings[i]); }
        }
        return JSON.stringify(o, null, 2);
    } catch (e) {
        return resultString;
    }
}

// Find a property by name. Accepts plain names ("Opacity", "Position"),
// or a path separated by "/" (e.g. "Effects/Drop Shadow/Opacity").
function mcpFindProperty(layer, propertyName) {
    if (!propertyName) { throw new Error("propertyName is required"); }
    var prop = null;
    if (propertyName.indexOf("/") !== -1) {
        var parts = propertyName.split("/");
        prop = layer;
        for (var p = 0; p < parts.length; p++) {
            prop = prop.property(parts[p]);
            if (!prop) { throw new Error("Property path not found: " + propertyName + " (failed at '" + parts[p] + "')"); }
        }
        return prop;
    }
    var transform = layer.property("ADBE Transform Group");
    if (transform) { prop = transform.property(propertyName); }
    if (!prop) { prop = layer.property(propertyName); }
    if (!prop) { throw new Error("Property '" + propertyName + "' not found on layer '" + layer.name + "'"); }
    return prop;
}

function mcpIsError(resultString) {
    try {
        var o = JSON.parse(resultString);
        return (o.status === "error" || o.success === false || (o.error !== undefined && o.error !== null));
    } catch (e) {
        return false;
    }
}

// --- deleteEffect: remove an effect from a layer by effectIndex or effectName ---
function deleteEffect(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        var effects = layer.property("ADBE Effect Parade");
        if (!effects || effects.numProperties === 0) { throw new Error("Layer '" + layer.name + "' has no effects"); }
        var effect = null;
        if (args.effectIndex !== undefined && args.effectIndex !== null) {
            if (args.effectIndex < 1 || args.effectIndex > effects.numProperties) { throw new Error("Effect index out of bounds: " + args.effectIndex); }
            effect = effects.property(args.effectIndex);
        } else if (args.effectName) {
            effect = effects.property(args.effectName);
        } else {
            throw new Error("Specify effectIndex or effectName");
        }
        if (!effect) { throw new Error("Effect not found: " + args.effectName); }
        var removedName = effect.name;
        effect.remove();
        var remaining = [];
        for (var i = 1; i <= effects.numProperties; i++) { remaining.push(effects.property(i).name); }
        return JSON.stringify({ status: "success", message: "Effect removed", removed: removedName, layer: layer.name, remainingEffects: remaining }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- listEffects: list the effects on a layer ---
function listEffects(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        var effects = layer.property("ADBE Effect Parade");
        var list = [];
        if (effects) {
            for (var i = 1; i <= effects.numProperties; i++) {
                var e = effects.property(i);
                list.push({ index: i, name: e.name, matchName: e.matchName, enabled: e.enabled });
            }
        }
        return JSON.stringify({ status: "success", layer: layer.name, effects: list }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- setKeyframeEase: Easy Ease / Ease In / Ease Out / Linear on keyframes ---
// args: easeType ("easyEase" | "easeIn" | "easeOut" | "linear"), influence (0.1-100, default 33.33),
//       keyIndices (optional array of 1-based key indices; default: all keys)
function setKeyframeEase(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        var prop = mcpFindProperty(layer, args.propertyName);
        if (!prop.numKeys || prop.numKeys === 0) { throw new Error("Property '" + prop.name + "' has no keyframes"); }
        var easeType = args.easeType || "easyEase";
        if (easeType !== "easyEase" && easeType !== "easeIn" && easeType !== "easeOut" && easeType !== "linear" && easeType !== "hold") {
            throw new Error("Unknown easeType '" + easeType + "'. Use easyEase, easeIn, easeOut, linear or hold, or bezier [x1, y1, x2, y2]");
        }
        var curve = args.bezier ? mcpParseEase(args.bezier) : null;
        var influence = (args.influence !== undefined && args.influence !== null) ? args.influence : 33.33;
        if (influence < 0.1) { influence = 0.1; }
        if (influence > 100) { influence = 100; }

        var keys = [];
        if (args.keyIndices && args.keyIndices.length) {
            keys = args.keyIndices;
        } else {
            for (var k = 1; k <= prop.numKeys; k++) { keys.push(k); }
        }

        var done = [];
        for (var n = 0; n < keys.length; n++) {
            var key = keys[n];
            if (key < 1 || key > prop.numKeys) { throw new Error("Key index out of bounds: " + key); }
            if (curve) {
                if (key === prop.numKeys) {
                    if (args.keyIndices && args.keyIndices.length) { mcpAddLayerWarning("Keyframe " + key + " is the last one: a curve shapes the movement to the next keyframe, so it was skipped"); }
                    continue;
                }
                mcpApplyEase(prop, key, curve);
            } else if (easeType === "hold") {
                mcpApplyEase(prop, key, "hold");
            } else if (easeType === "linear") {
                prop.setInterpolationTypeAtKey(key, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);
            } else {
                var dims = prop.keyInTemporalEase(key).length;
                var easeArr = [];
                for (var d = 0; d < dims; d++) { easeArr.push(new KeyframeEase(0, influence)); }
                var inEase = (easeType === "easyEase" || easeType === "easeIn") ? easeArr : prop.keyInTemporalEase(key);
                var outEase = (easeType === "easyEase" || easeType === "easeOut") ? easeArr : prop.keyOutTemporalEase(key);
                var inType = (easeType === "easeOut") ? prop.keyInInterpolationType(key) : KeyframeInterpolationType.BEZIER;
                var outType = (easeType === "easeIn") ? prop.keyOutInterpolationType(key) : KeyframeInterpolationType.BEZIER;
                prop.setInterpolationTypeAtKey(key, inType, outType);
                prop.setTemporalEaseAtKey(key, inEase, outEase);
            }
            done.push(key);
        }
        return JSON.stringify({ status: "success", message: "Applied " + (curve ? "the curve [" + curve.join(", ") + "]" : "'" + easeType + "'") + " to " + done.length + " keyframe(s)", property: prop.name, layer: layer.name, keys: done, influence: (curve || easeType === "hold" || easeType === "linear") ? undefined : influence }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// Set an output module's file. `om.file = new File(...)` turns characters such as ş, ğ, ı, İ into "??"
// in this After Effects version and the render goes to a wrong folder; setSettings keeps them.
function mcpSetOutputFile(om, filePath) {
    var full = new File(filePath).fsName;
    try { om.setSettings({ "Output File Info": { "Full Flat Path": full } }); }
    catch (e) { om.file = new File(filePath); }
}

// Is the file inside the folder? "/Volumes/<startup disk>/..." and "/..." are the same place; AE
// returns the first form for paths set with setSettings.
function mcpIsInFolder(filePath, folder) {
    var f = String(filePath).toLowerCase(), d = String(folder.fsName).toLowerCase();
    if (d.indexOf("/volumes/") !== 0) { f = f.replace(/^\/volumes\/[^\/]+\//, "/"); }
    return f.indexOf(d + "/") === 0 || f.indexOf(d + "\\") === 0;
}

// --- addToRenderQueue: add a comp to the render queue, optionally set output and start rendering ---
// args: outputPath (optional, full path incl. file name), outputModuleTemplate (optional, e.g. "H.264 - Match Render Settings - 15 Mbps"),
//       renderSettingsTemplate (optional, e.g. "Best Settings"), startRender (default false)
function addToRenderQueue(args) {
    try {
        var comp = mcpFindComp(args);
        var rq = app.project.renderQueue;
        var rqItem = rq.items.add(comp);
        var warnings = [];
        if (args.renderSettingsTemplate) {
            try { rqItem.applyTemplate(args.renderSettingsTemplate); }
            catch (e1) { warnings.push("Render settings template not applied: " + e1.toString() + ". Available: " + rqItem.templates.join(", ")); }
        }
        var om = rqItem.outputModule(1);
        if (args.outputModuleTemplate) {
            try { om.applyTemplate(args.outputModuleTemplate); }
            catch (e2) { warnings.push("Output module template not applied: " + e2.toString() + ". Available: " + om.templates.join(", ")); }
        }
        if (args.outputPath) { mcpSetOutputFile(om, args.outputPath); }
        var outFile = om.file ? om.file.fsName : null;
        if (args.outputPath && outFile && outFile.indexOf("?") >= 0) {
            warnings.push("After Effects did not keep the output path correctly; check it in the render queue.");
        }
        // Without outputPath After Effects uses the last output folder, often another project's
        if (!args.outputPath && outFile && app.project.file && !mcpIsInFolder(outFile, app.project.file.parent)) {
            if (args.startRender === true) {
                rqItem.remove();
                throw new Error("Not rendered: without outputPath After Effects would write to '" + outFile + "', outside the project folder. Give outputPath.");
            }
            warnings.push("The output is outside the project folder (After Effects remembers the last one): " + outFile + ". Give outputPath to choose it.");
        }
        var rendered = false;
        if (args.startRender === true) {
            rq.render();
            rendered = true;
        }
        return JSON.stringify({
            status: "success",
            message: rendered ? "Render finished" : "Added to render queue",
            composition: comp.name,
            renderQueueIndex: rqItem.index !== undefined ? rqItem.index : rq.numItems,
            outputFile: outFile,
            rendered: rendered,
            warnings: warnings
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- listRenderTemplates: names of the render settings and output module templates ---
// Read from an existing render queue item when there is one; otherwise a temporary item is added
// and removed again (that marks the project as changed).
function listRenderTemplates(args) {
    var rq = app.project.renderQueue;
    var item = null, temp = false;
    try {
        if (rq.numItems > 0) {
            item = rq.item(1);
        } else {
            var comp = null;
            for (var i = 1; i <= app.project.numItems; i++) { if (app.project.item(i) instanceof CompItem) { comp = app.project.item(i); break; } }
            if (!comp) { throw new Error("The project has no composition to read the templates from"); }
            item = rq.items.add(comp);
            temp = true;
        }
        var result = {
            status: "success",
            renderSettingsTemplates: item.templates,
            outputModuleTemplates: item.outputModule(1).templates
        };
        if (temp) { result.note = "A temporary render queue item was added and removed to read the templates, so the project now shows unsaved changes."; }
        return JSON.stringify(result, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (temp && item) { try { item.remove(); } catch (e) {} }
    }
}

// --- renderPrecheck: everything the server needs before starting a background render (aerender) ---
// aerender renders the project file on disk, so the project must be saved; unsaved changes are an
// error unless saveFirst (save now) or allowUnsaved (render the saved version) is given.
// args: compName/compIndex, or wholeQueue: true for the queued render queue items; saveFirst, allowUnsaved
function renderPrecheck(args) {
    try {
        var proj = app.project;
        if (!proj.file) {
            throw new Error("The project has never been saved. Background renders use the saved file: save it first with save-project and a path.");
        }
        var dirty = (typeof proj.dirty === "boolean") ? proj.dirty : null;
        var saved = false, backupFile = null;
        if (dirty === true) {
            if (args.saveFirst) {
                var bk = mcpBackupProjectFile(proj.file, 10);
                proj.save(); saved = true; dirty = false;
                if (bk) { backupFile = bk.file; }
            }
            else if (!args.allowUnsaved) {
                throw new Error("The project has unsaved changes, and the background render uses the saved file. Use saveFirst: true to save now, or allowUnsaved: true to render the last saved version.");
            }
        }

        var result = { status: "success", projectFile: proj.file.fsName, savedNow: saved, unsavedChanges: dirty };
        if (backupFile) { result.backup = backupFile; }
        var aeFolder = null;
        try { aeFolder = Folder.appPackage.parent.fsName; } catch (eApp) {}
        result.aeFolder = aeFolder;

        var rq = proj.renderQueue, i;
        if (args.wholeQueue) {
            var queued = [];
            for (i = 1; i <= rq.numItems; i++) {
                var it = rq.item(i);
                if (it.status === RQItemStatus.QUEUED) {
                    var c = it.comp;
                    queued.push({
                        rqIndex: i, comp: c.name, bgColor: [c.bgColor[0], c.bgColor[1], c.bgColor[2]],
                        frames: Math.round(it.timeSpanDuration * c.frameRate),
                        output: it.numOutputModules > 0 && it.outputModule(1).file ? it.outputModule(1).file.fsName : null
                    });
                }
            }
            if (!queued.length) { throw new Error("No queued items in the render queue"); }
            result.queued = queued;
            var total = 0;
            for (i = 0; i < queued.length; i++) { total += queued[i].frames; }
            result.totalFrames = total;
            return JSON.stringify(result, null, 2);
        }

        var comp = mcpFindComp(args);
        var sameName = 0;
        for (i = 1; i <= proj.numItems; i++) { if (proj.item(i) instanceof CompItem && proj.item(i).name === comp.name) { sameName++; } }
        if (sameName > 1) {
            throw new Error(sameName + " compositions are named '" + comp.name + "'; the background render finds comps by name, so rename one first");
        }
        // aerender uses the first queued render queue item of this comp (with its settings), if any
        var rqItem = null;
        for (i = 1; i <= rq.numItems; i++) {
            if (rq.item(i).comp === comp && rq.item(i).status === RQItemStatus.QUEUED) { rqItem = rq.item(i); break; }
        }
        var fps = comp.frameRate;
        result.comp = {
            name: comp.name, frameRate: fps, width: comp.width, height: comp.height,
            bgColor: [comp.bgColor[0], comp.bgColor[1], comp.bgColor[2]],
            workAreaStart: mcpRound(comp.workAreaStart), workAreaDuration: mcpRound(comp.workAreaDuration),
            workAreaFrames: Math.round(comp.workAreaDuration * fps)
        };
        if (rqItem) {
            result.renderQueueItem = {
                rqIndex: rqItem.index !== undefined ? rqItem.index : null,
                frames: Math.round(rqItem.timeSpanDuration * fps),
                output: rqItem.numOutputModules > 0 && rqItem.outputModule(1).file ? rqItem.outputModule(1).file.fsName : null
            };
        }
        result.totalFrames = rqItem ? result.renderQueueItem.frames : result.comp.workAreaFrames;
        return JSON.stringify(result, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- Backups before saving ---
// Copies the .aep that is about to be overwritten to <project folder>/_backup/<name>_YYYYMMDD_HHMMSS.aep
// and keeps only the newest `keep` backups of that project. Returns the backup path, or null when
// there was no file on disk yet.
function mcpPad2(n) { return (n < 10 ? "0" : "") + n; }

function mcpBackupProjectFile(target, keep) {
    if (!target || !target.exists) { return null; }
    var folder = new Folder(target.parent.fsName + "/_backup");
    if (!folder.exists && !folder.create()) { throw new Error("Could not create the backup folder " + folder.fsName); }
    var base = decodeURI(target.name).replace(/\.aep$/i, "");
    var d = new Date();
    var stamp = d.getFullYear() + mcpPad2(d.getMonth() + 1) + mcpPad2(d.getDate()) + "_" +
        mcpPad2(d.getHours()) + mcpPad2(d.getMinutes()) + mcpPad2(d.getSeconds());
    var copy = new File(folder.fsName + "/" + base + "_" + stamp + ".aep");
    // Two saves in the same second: do not overwrite the first backup
    for (var n = 2; copy.exists; n++) { copy = new File(folder.fsName + "/" + base + "_" + stamp + "_" + n + ".aep"); }
    if (!target.copy(copy.fsName)) { throw new Error("Backup failed: could not copy to " + copy.fsName + " (" + target.error + ")"); }

    // Remove the oldest backups of this project beyond `keep` (names sort by time)
    var removed = 0;
    if (keep && keep > 0) {
        var pattern = new RegExp("^" + base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "_\\d{8}_\\d{6}(_\\d+)?\\.aep$", "i");
        var files = folder.getFiles(function (f) { return (f instanceof File) && pattern.test(decodeURI(f.name)); });
        files.sort(function (x, y) { return decodeURI(x.name) < decodeURI(y.name) ? -1 : 1; });
        for (var i = 0; i < files.length - keep; i++) { if (files[i].remove()) { removed++; } }
    }
    return { file: copy.fsName, removedOld: removed };
}

// --- saveProject: save the current project, or save it to a new path ---
// args: path (optional full path ending in .aep). Without path, the project must already have been saved once.
//       backup (default true): copy the file that gets overwritten to _backup first; keepBackups (default 10)
function saveProject(args) {
    try {
        var target;
        if (args.path) {
            target = new File(args.path);
            if (!target.parent.exists && !target.parent.create()) {
                throw new Error("Could not create the folder " + target.parent.fsName);
            }
        } else {
            if (!app.project.file) {
                throw new Error("This project has never been saved. Provide a 'path' (e.g. ~/Documents/MyProject.aep).");
            }
            target = app.project.file;
        }
        var backup = null;
        if (args.backup !== false) {
            backup = mcpBackupProjectFile(target, args.keepBackups === undefined ? 10 : args.keepBackups);
        }
        if (args.path) { app.project.save(target); } else { app.project.save(); }
        var result = { status: "success", message: "Project saved", file: app.project.file ? app.project.file.fsName : null };
        if (backup) {
            result.backup = backup.file;
            if (backup.removedOld) { result.removedOldBackups = backup.removedOld; }
        } else if (args.backup !== false) {
            result.backup = null;
            result.note = "No backup: there was no file at this path yet.";
        }
        return JSON.stringify(result, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- exportFrame: save one frame of a composition as a PNG file ---
// args: compIndex/compName, timeInSeconds or frame (default: current time), outputPath (required),
//       fullResolution (default true: temporarily render at Full resolution),
//       includeBackground (default true: fill with the comp background color instead of transparency)
function exportFrame(args) {
    var comp = null;
    var oldResolution = null;
    var bgLayer = null;
    var bgSource = null;
    var bgFolder = null;
    var savedSelection = null;
    try {
        comp = mcpFindComp(args);
        if (!args.outputPath) { throw new Error("outputPath is required"); }

        var t;
        if (args.frame !== undefined && args.frame !== null) {
            t = args.frame * comp.frameDuration;
        } else if (args.timeInSeconds !== undefined && args.timeInSeconds !== null) {
            t = args.timeInSeconds;
        } else {
            t = comp.time;
        }
        if (t < 0 || t > comp.duration) {
            throw new Error("Time " + t + "s is outside the composition (0 - " + comp.duration + "s)");
        }

        var outFile = new File(args.outputPath);
        if (!outFile.parent.exists) { outFile.parent.create(); }
        if (outFile.exists) { outFile.remove(); }

        // Render resolution: full, half, third, quarter, current (the viewer's setting), or auto
        // (the lowest that still gives previewSize pixels on the longest side: much faster for 4K
        // previews that are shrunk anyway)
        var resolution = args.resolution || (args.fullResolution === false ? "current" : "full");
        var factors = { full: 1, half: 2, third: 3, quarter: 4 };
        var factor = null;
        if (resolution === "auto") {
            var longest = Math.max(comp.width, comp.height);
            var target = args.previewSize || 1280;
            factor = 1;
            for (var cf = 4; cf >= 1; cf--) { if (longest / cf >= target) { factor = cf; break; } }
        } else if (resolution !== "current") {
            factor = factors[resolution];
            if (!factor) { throw new Error("resolution must be auto, full, half, third, quarter or current"); }
        }
        if (factor) {
            oldResolution = comp.resolutionFactor;
            comp.resolutionFactor = [factor, factor];
        }
        var usedFactor = comp.resolutionFactor;
        var renderStart = new Date().getTime();

        // The comp background color is not rendered (it stays transparent), so add a temporary
        // solid in that color under all layers.
        var includeBackground = (args.includeBackground !== false);
        if (includeBackground) {
            var itemsBefore = app.project.numItems;
            savedSelection = mcpSaveSelection(comp);
            bgLayer = comp.layers.addSolid(comp.bgColor, "__mcp_export_bg__", comp.width, comp.height, comp.pixelAspect, comp.duration);
            bgSource = bgLayer.source;
            // addSolid also creates a "Solids" folder when there is none: remember it to clean up
            if (app.project.numItems > itemsBefore + 1 && bgSource.parentFolder !== app.project.rootFolder) {
                bgFolder = bgSource.parentFolder;
            }
            bgLayer.moveToEnd();
            bgLayer.startTime = 0;
        }

        // Wait until the file is written before removing the temporary background
        mcpSaveFrame(comp, t, outFile, 10000);

        var names = { 1: "full", 2: "half", 3: "third", 4: "quarter" };
        return JSON.stringify({
            status: "success",
            message: "Frame exported",
            composition: comp.name,
            timeInSeconds: t,
            frame: Math.round(t / comp.frameDuration),
            width: Math.ceil(comp.width / usedFactor[0]),
            height: Math.ceil(comp.height / usedFactor[1]),
            compSize: [comp.width, comp.height],
            resolution: names[usedFactor[0]] || ("1/" + usedFactor[0]),
            renderSeconds: mcpRound((new Date().getTime() - renderStart) / 1000),
            background: includeBackground ? "comp background color" : "transparent",
            file: outFile.fsName,
            floatFix: mcpFloatCalibration(args)
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (bgLayer) {
            try { bgLayer.remove(); } catch (e1) {}
        }
        if (bgSource) {
            try { bgSource.remove(); } catch (e2) {}
        }
        if (bgFolder) {
            try { if (bgFolder.numItems === 0) { bgFolder.remove(); } } catch (e3) {}
        }
        if (savedSelection) { mcpRestoreSelection(comp, savedSelection); }
        if (comp && oldResolution) {
            try { comp.resolutionFactor = oldResolution; } catch (e) {}
        }
    }
}

// --- Save a comp frame to PNG and wait until it is written ---
// saveFrameToPng returns a promise-like object; its wait() blocks until the PNG is on disk. Without it
// (older After Effects) the file is polled. Polling alone is not enough: with some footage (movies with
// alpha such as QuickTime Animation or ProRes 4444) the file stays empty until the script ends, so the
// loop always ran into its timeout (30 s for a contact sheet).
function mcpSaveFrame(comp, time, file, maxMs) {
    var p = comp.saveFrameToPng(time, file);
    if (p && typeof p.wait === "function") {
        p.wait();
        if (p._hasException) { throw new Error("Could not save the frame: " + p._exception); }
        if (file.exists && file.length > 0) { return; }
    }
    var waited = 0, lastLength = -1, limit = maxMs || 10000;
    while (waited < limit) {
        if (file.exists && file.length > 0 && file.length === lastLength) { return; }
        lastLength = file.exists ? file.length : -1;
        $.sleep(50);
        waited += 50;
    }
}

// --- exportContactSheet: several evenly spaced frames of a comp in one PNG ---
// Builds a temporary comp with the source comp nested once per frame (each shifted in time),
// renders it once and removes it again.
// args: frames (default 8) or times [s..], startTime/endTime or useWorkArea, columns,
// cellWidth (default 480), labels (default true), includeBackground (default true), outputPath
function exportContactSheet(args) {
    var sheet = null;
    var sources = [];
    var folderBefore = {};
    var undoOpen = false;
    // Rendering the nested copies moves the source comp's time indicator to the last frame:
    // remember it and put it back at the end.
    var comp = null, savedTime = null;
    try {
        comp = mcpFindComp(args);
        savedTime = comp.time;
        if (!args.outputPath) { throw new Error("outputPath is required"); }
        var fd = comp.frameDuration;
        var lastFrameTime = Math.max(0, comp.duration - fd);

        // Times of the frames
        var times = [], i;
        if (args.times && args.times.length) {
            for (i = 0; i < args.times.length; i++) {
                if (args.times[i] < 0 || args.times[i] > comp.duration) {
                    throw new Error("Time " + args.times[i] + "s is outside the composition (0 - " + comp.duration + "s)");
                }
                times.push(Math.min(lastFrameTime, Math.round(args.times[i] / fd) * fd));
            }
        } else {
            var start = 0, end = lastFrameTime;
            if (args.useWorkArea) { start = comp.workAreaStart; end = comp.workAreaStart + comp.workAreaDuration - fd; }
            if (args.startTime !== undefined && args.startTime !== null) { start = args.startTime; }
            if (args.endTime !== undefined && args.endTime !== null) { end = args.endTime; }
            start = Math.max(0, start); end = Math.min(lastFrameTime, end);
            if (end < start) { throw new Error("endTime is before startTime"); }
            var n = args.frames || 8;
            if (n < 1 || n > 64) { throw new Error("frames must be 1 - 64"); }
            for (i = 0; i < n; i++) {
                var t = (n === 1) ? start : start + i * (end - start) / (n - 1);
                times.push(Math.min(lastFrameTime, Math.round(t / fd) * fd));
            }
        }
        if (times.length > 64) { throw new Error("At most 64 frames"); }

        // Layout
        var count = times.length;
        var cols = args.columns;
        if (!cols) {
            // 3 or 4 columns, whichever leaves fewer empty cells (4 on a tie)
            var empty3 = Math.ceil(count / 3) * 3 - count, empty4 = Math.ceil(count / 4) * 4 - count;
            cols = (count <= 4) ? count : (empty3 < empty4 ? 3 : 4);
        }
        cols = Math.min(count, cols);
        var rows = Math.ceil(count / cols);
        var cellW = Math.round(args.cellWidth || 480);
        var scale = cellW / (comp.width * comp.pixelAspect);
        var cellH = Math.round(comp.height * scale);
        var labels = (args.labels !== false);
        var labelH = labels ? Math.max(22, Math.round(cellW * 0.06)) : 0;
        var gap = Math.max(4, Math.round(cellW * 0.02));
        var sheetW = cols * cellW + (cols + 1) * gap;
        var sheetH = rows * (cellH + labelH) + (rows + 1) * gap;
        if (sheetW > 30000 || sheetH > 30000) { throw new Error("Contact sheet would be " + sheetW + "x" + sheetH + "; use a smaller cellWidth or fewer frames"); }
        // Speed: build the sheet k times larger and render it at 1/k resolution. After Effects then
        // renders the nested comps at 1/k too, instead of at full size before scaling them down.
        var k = Math.max(1, Math.min(4, Math.floor(1 / scale)));
        while (k > 1 && (sheetW * k > 30000 || sheetH * k > 30000)) { k--; }
        var kCellW = cellW * k, kCellH = cellH * k, kLabelH = labelH * k, kGap = gap * k, kScale = scale * k;

        // Remember existing folders so a "Solids" folder made here can be removed
        for (i = 1; i <= app.project.numItems; i++) { if (app.project.item(i) instanceof FolderItem) { folderBefore[app.project.item(i).id] = true; } }

        app.beginUndoGroup("MCP Contact Sheet");
        undoOpen = true;
        sheet = app.project.items.addComp("__mcp_contact_sheet__", sheetW * k, sheetH * k, 1, Math.max(1, fd * 2), comp.frameRate);
        sheet.bgColor = [0.1, 0.1, 0.1];
        sheet.resolutionFactor = [k, k];
        sheet.motionBlur = comp.motionBlur;
        sheet.frameBlending = comp.frameBlending;
        sheet.shutterAngle = comp.shutterAngle;
        sheet.shutterPhase = comp.shutterPhase;

        var sheetBg = sheet.layers.addSolid([0.1, 0.1, 0.1], "__mcp_sheet_bg__", sheetW * k, sheetH * k, 1, sheet.duration);
        sources.push(sheetBg.source);
        var cellBgSource = null;
        var includeBackground = (args.includeBackground !== false);
        var renderStart = new Date().getTime();

        var frameList = [];
        for (i = 0; i < count; i++) {
            var col = i % cols, row = Math.floor(i / cols);
            var x0 = kGap + col * (kCellW + kGap);
            var y0 = kGap + row * (kCellH + kLabelH + kGap);
            var center = [x0 + kCellW / 2, y0 + kCellH / 2];

            if (includeBackground) {
                var bg;
                if (!cellBgSource) {
                    bg = sheet.layers.addSolid(comp.bgColor, "__mcp_cell_bg__", comp.width, comp.height, comp.pixelAspect, sheet.duration);
                    cellBgSource = bg.source;
                    sources.push(cellBgSource);
                } else {
                    bg = sheet.layers.add(cellBgSource);
                }
                bg.property("ADBE Transform Group").property("ADBE Position").setValue(center);
                bg.property("ADBE Transform Group").property("ADBE Scale").setValue([kScale * 100, kScale * 100]);
            }

            var layer = sheet.layers.add(comp);
            layer.startTime = -times[i];
            layer.property("ADBE Transform Group").property("ADBE Position").setValue(center);
            layer.property("ADBE Transform Group").property("ADBE Scale").setValue([kScale * 100, kScale * 100]);

            var frameNo = Math.round(times[i] / fd);
            var tc = timeToCurrentFormat(times[i], comp.frameRate);
            if (labels) {
                var txt = sheet.layers.addText(tc + "   f " + frameNo);
                var src = txt.property("ADBE Text Properties").property("ADBE Text Document");
                var doc = src.value;
                doc.fontSize = Math.round(kLabelH * 0.6);
                doc.applyFill = true;
                doc.fillColor = [0.85, 0.85, 0.85];
                doc.applyStroke = false;
                doc.justification = ParagraphJustification.LEFT_JUSTIFY;
                // New text takes the last Character panel settings: reset the ones that change the label
                try { doc.allCaps = false; doc.smallCaps = false; doc.fauxBold = false; doc.fauxItalic = false; } catch (eCaps) {}
                try { doc.tracking = 0; doc.baselineShift = 0; doc.horizontalScale = 1; doc.verticalScale = 1; } catch (eSpace) {}
                src.setValue(doc);
                txt.property("ADBE Transform Group").property("ADBE Position").setValue([x0 + 2 * k, y0 + kCellH + kLabelH * 0.72]);
            }
            frameList.push({ index: i + 1, timeInSeconds: mcpRound(times[i]), frame: frameNo, timecode: tc, column: col + 1, row: row + 1 });
        }
        sheetBg.moveToEnd();

        var outFile = new File(args.outputPath);
        if (!outFile.parent.exists) { outFile.parent.create(); }
        if (outFile.exists) { outFile.remove(); }
        mcpSaveFrame(sheet, 0, outFile, 30000);
        if (!outFile.exists || outFile.length === 0) { throw new Error("The contact sheet was not written to " + outFile.fsName); }

        return JSON.stringify({
            status: "success",
            message: "Contact sheet of " + count + " frames exported",
            composition: comp.name,
            frames: frameList,
            columns: cols,
            rows: rows,
            cellSize: [cellW, cellH],
            width: sheetW,
            height: sheetH,
            renderedAt: k === 1 ? "full" : "1/" + k + " (nested comps rendered at reduced resolution)",
            renderSeconds: mcpRound((new Date().getTime() - renderStart) / 1000),
            file: outFile.fsName,
            floatFix: mcpFloatCalibration(args)
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (sheet) { try { sheet.remove(); } catch (e1) {} }
        if (comp && savedTime !== null) { try { comp.time = savedTime; } catch (eT) {} }
        for (var s = 0; s < sources.length; s++) { try { sources[s].remove(); } catch (e2) {} }
        // A "Solids" folder created for the temporary solids
        try {
            for (var f = app.project.numItems; f >= 1; f--) {
                var it = app.project.item(f);
                if (it instanceof FolderItem && !folderBefore[it.id] && it.numItems === 0) { it.remove(); }
            }
        } catch (e3) {}
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// --- 32 bpc frame fix ---
// In a 32 bpc project, comp.saveFrameToPng writes every value divided by 10 (measured in AE 27.1:
// 0.78 gray comes out as 0.078, 1.0 as 0.1), so frames look almost black. The server corrects the
// PNG. To learn the factor instead of assuming it, this renders a tiny 0.5 gray calibration frame
// (a shape layer, so no project items are left behind) that the server measures once per session.
function mcpFloatCalibration(args) {
    if (app.project.bitsPerChannel !== 32) { return null; }
    var info = { bitsPerChannel: 32 };
    if (args && args.floatScaleKnown) { return info; }
    var calib = null;
    try {
        calib = app.project.items.addComp("__mcp_calibration__", 8, 8, 1, 1, 25);
        var shape = calib.layers.addShape();
        var vectors = shape.property("ADBE Root Vectors Group");
        var rect = vectors.addProperty("ADBE Vector Shape - Rect");
        rect.property("ADBE Vector Rect Size").setValue([100, 100]);
        var fill = vectors.addProperty("ADBE Vector Graphic - Fill");
        fill.property("ADBE Vector Fill Color").setValue([0.5, 0.5, 0.5, 1]);
        var f = new File(new File(getCommandFilePath()).parent.fsName + "/ae_mcp_calibration32.png");
        if (f.exists) { f.remove(); }
        mcpSaveFrame(calib, 0, f, 5000);
        if (f.exists) {
            info.calibrationFile = f.fsName;
            info.calibrationValue = 0.5;
        }
    } catch (e) {
        info.calibrationError = e.toString();
    } finally {
        if (calib) { try { calib.remove(); } catch (e2) {} }
    }
    return info;
}

// Accept colors as [r,g,b] in 0-1 or 0-255
function mcpColor(c, label) {
    if (!c || c.length < 3) { throw new Error(label + " must be [r, g, b]"); }
    var scale = (c[0] > 1 || c[1] > 1 || c[2] > 1) ? 255 : 1;
    return [c[0] / scale, c[1] / scale, c[2] / scale];
}

function mcpRound(v) { return Math.round(v * 1000) / 1000; }

// PostScript names of installed fonts whose family matches the start of name (before "-")
function mcpSimilarFonts(name, limit) {
    var out = [];
    try {
        var key = String(name).split("-")[0].toLowerCase().replace(/[^a-z0-9]/g, "");
        if (!key || !app.fonts || !app.fonts.allFonts) { return out; }
        var groups = app.fonts.allFonts;
        for (var g = 0; g < groups.length && out.length < limit; g++) {
            for (var f = 0; f < groups[g].length && out.length < limit; f++) {
                var font = groups[g][f];
                var fam = String(font.familyName).toLowerCase().replace(/[^a-z0-9]/g, "");
                if (fam && (fam.indexOf(key) !== -1 || key.indexOf(fam) !== -1)) { out.push(font.postScriptName); }
            }
        }
    } catch (e) {}
    return out;
}

// --- setTextStyle: change the text and character/paragraph style of a text layer ---
// args: comp/layer target, text, font (PostScript name) or fontFamily + fontStyle, fontSize,
//       fillColor, strokeColor, strokeWidth (0 removes the stroke), strokeOverFill, tracking,
//       leading (0 = auto), justification (left|center|right), allCaps, smallCaps, fauxBold,
//       fauxItalic, baselineShift
// If Source Text has keyframes, every keyframe gets the same style.
// ---- Character styles (AE 24.3+ CharacterRange API) ----
// Order matters when writing: applyFill/applyStroke before their colors.
var MCP_CHAR_PROPS = ["font", "fontSize", "applyFill", "fillColor", "applyStroke", "strokeColor", "strokeWidth",
    "tracking", "leading", "autoLeading", "baselineShift", "horizontalScale", "verticalScale",
    "fauxBold", "fauxItalic", "allCaps", "smallCaps", "tsume"];

function mcpCanUseRanges(doc) {
    try { return typeof doc.characterRange === "function"; } catch (e) { return false; }
}

function mcpStyleKey(style) {
    var parts = [];
    for (var i = 0; i < MCP_CHAR_PROPS.length; i++) {
        var p = MCP_CHAR_PROPS[i];
        if (!style.hasOwnProperty(p)) { continue; }
        var v = style[p];
        if (v instanceof Array) { var a = []; for (var k = 0; k < v.length; k++) { a.push(Math.round(v[k] * 1000) / 1000); } v = a.join(","); }
        else if (typeof v === "number") { v = Math.round(v * 1000) / 1000; }
        parts.push(p + "=" + v);
    }
    return parts.join("|");
}

// Style of each character of a TextDocument, or null when this After Effects cannot read it
function mcpReadCharStyles(doc) {
    if (!mcpCanUseRanges(doc)) { return null; }
    var text = doc.text, out = [];
    for (var i = 0; i < text.length; i++) {
        var r, st = {};
        try { r = doc.characterRange(i, i + 1); } catch (e) { return null; }
        for (var k = 0; k < MCP_CHAR_PROPS.length; k++) {
            try {
                var v = r[MCP_CHAR_PROPS[k]];
                if (v !== undefined && v !== null) { st[MCP_CHAR_PROPS[k]] = (v instanceof Array) ? v.slice(0) : v; }
            } catch (e2) {}
        }
        out.push(st);
    }
    return out;
}

// Group per-character styles into runs [{start, end, style}]
function mcpStyleRuns(styles) {
    var runs = [];
    for (var i = 0; i < styles.length; i++) {
        var key = mcpStyleKey(styles[i]);
        if (runs.length && runs[runs.length - 1].key === key) { runs[runs.length - 1].end = i + 1; }
        else { runs.push({ start: i, end: i + 1, key: key, style: styles[i] }); }
    }
    return runs;
}

// Short readable description of style runs (for inspect-layers and replies)
function mcpDescribeRuns(doc, runs) {
    var out = [];
    for (var i = 0; i < runs.length; i++) {
        var st = runs[i].style, d = { start: runs[i].start, end: runs[i].end, text: doc.text.substring(runs[i].start, runs[i].end) };
        if (st.font !== undefined) { d.font = st.font; }
        if (st.fontSize !== undefined) { d.fontSize = mcpRound(st.fontSize); }
        if (st.applyFill && st.fillColor) { d.fillColor = [mcpRound(st.fillColor[0]), mcpRound(st.fillColor[1]), mcpRound(st.fillColor[2])]; }
        if (st.applyStroke && st.strokeColor) { d.stroke = { color: [mcpRound(st.strokeColor[0]), mcpRound(st.strokeColor[1]), mcpRound(st.strokeColor[2])], width: st.strokeWidth }; }
        if (st.tracking) { d.tracking = st.tracking; }
        if (st.fauxBold) { d.fauxBold = true; }
        if (st.fauxItalic) { d.fauxItalic = true; }
        if (st.baselineShift) { d.baselineShift = st.baselineShift; }
        out.push(d);
    }
    return out;
}

// Write styles (one per character) back onto a TextDocument, run by run
function mcpWriteCharStyles(doc, styles) {
    var runs = mcpStyleRuns(styles);
    for (var i = 0; i < runs.length; i++) {
        var r = doc.characterRange(runs[i].start, runs[i].end);
        for (var k = 0; k < MCP_CHAR_PROPS.length; k++) {
            var p = MCP_CHAR_PROPS[k];
            if (!runs[i].style.hasOwnProperty(p)) { continue; }
            try { r[p] = runs[i].style[p]; } catch (e) {}
        }
    }
}

// Style for each character of newText, from the old per-character styles.
// pieces: optional [{oldStart, oldEnd, newText}] replaced segments (replace-text); unchanged characters
// keep their own style and a replaced segment takes the style of its first old character.
// Without pieces: if old and new have the same number of words, each new word takes the style of the
// matching old word; otherwise everything takes the first character's style.
function mcpMapStyles(oldText, oldStyles, newText, pieces) {
    var out = [], i;
    if (!oldStyles.length) { return null; }
    if (pieces) {
        var pos = 0;
        for (var p = 0; p < pieces.length; p++) {
            for (i = pos; i < pieces[p].oldStart; i++) { out.push(oldStyles[i]); }
            var segStyle = oldStyles[Math.min(pieces[p].oldStart, oldStyles.length - 1)];
            for (i = 0; i < pieces[p].newText.length; i++) { out.push(segStyle); }
            pos = pieces[p].oldEnd;
        }
        for (i = pos; i < oldText.length; i++) { out.push(oldStyles[i]); }
        return { styles: out, method: "kept around the replaced text" };
    }
    function words(t) {
        var res = [], re = /\S+/g, m;
        while ((m = re.exec(t)) !== null) { res.push({ start: m.index, end: m.index + m[0].length }); }
        return res;
    }
    var ow = words(oldText), nw = words(newText);
    if (ow.length && ow.length === nw.length) {
        // Characters of word n take old word n's style (its first character's); the spaces before word n
        // take the style of the old spaces before old word n, so gaps keep their width
        var w = 0;
        for (i = 0; i < newText.length; i++) {
            while (w < nw.length && i >= nw[w].end) { w++; }
            if (w < nw.length && i >= nw[w].start) {
                out.push(oldStyles[ow[w].start]);
            } else {
                var gapEnd = (w < ow.length) ? ow[w].start : oldText.length;
                var gapStart = (w > 0) ? ow[w - 1].end : 0;
                var src = (gapEnd > gapStart) ? gapEnd - 1 : Math.max(0, Math.min(gapStart, oldStyles.length - 1));
                if (w >= ow.length) { src = oldStyles.length - 1; }
                out.push(oldStyles[src]);
            }
        }
        return { styles: out, method: "word by word" };
    }
    // Different word count: keep the styles of the unchanged start and end. In the changed middle a
    // word that also was in the old middle keeps that word's style, the first new word takes the first
    // old word's style, other new words follow the word before them, and spaces take an old space's style.
    var pre = 0, maxPre = Math.min(oldText.length, newText.length);
    while (pre < maxPre && oldText.charAt(pre) === newText.charAt(pre)) { pre++; }
    var suf = 0, maxSuf = Math.min(oldText.length, newText.length) - pre;
    while (suf < maxSuf && oldText.charAt(oldText.length - 1 - suf) === newText.charAt(newText.length - 1 - suf)) { suf++; }
    var oldMidStart = pre, oldMidEnd = oldText.length - suf;
    var newMid = newText.substring(pre, newText.length - suf);
    for (i = 0; i < pre; i++) { out.push(oldStyles[i]); }
    if (newMid.length) {
        var anchor = Math.min(oldMidStart, oldStyles.length - 1);
        var oldMidWords = words(oldText.substring(oldMidStart, oldMidEnd));
        var spaceStyle = null;
        for (i = oldMidStart; i < oldMidEnd; i++) { if (/\s/.test(oldText.charAt(i))) { spaceStyle = oldStyles[i]; break; } }
        if (!spaceStyle) {
            if (pre > 0 && /\s/.test(oldText.charAt(pre - 1))) { spaceStyle = oldStyles[pre - 1]; }
            else if (oldMidEnd < oldText.length && /\s/.test(oldText.charAt(oldMidEnd))) { spaceStyle = oldStyles[oldMidEnd]; }
        }
        function norm(t) { return t.toLowerCase().replace(/[.,;:!?'"\u2019]+$/, ""); }
        var oldWordText = [];
        for (i = 0; i < oldMidWords.length; i++) {
            oldWordText.push(norm(oldText.substring(oldMidStart + oldMidWords[i].start, oldMidStart + oldMidWords[i].end)));
        }
        var newMidWords = words(newMid);
        var prev = oldMidWords.length ? oldStyles[oldMidStart + oldMidWords[0].start] : oldStyles[anchor];
        var styleAt = [];
        for (var nwI = 0; nwI < newMidWords.length; nwI++) {
            var wt = norm(newMid.substring(newMidWords[nwI].start, newMidWords[nwI].end));
            var found = -1;
            for (var owI = 0; owI < oldWordText.length; owI++) { if (oldWordText[owI] === wt) { found = owI; break; } }
            if (found >= 0) { prev = oldStyles[oldMidStart + oldMidWords[found].start]; }
            styleAt.push(prev);
        }
        var wI = 0;
        for (i = 0; i < newMid.length; i++) {
            while (wI < newMidWords.length && i >= newMidWords[wI].end) { wI++; }
            if (wI < newMidWords.length && i >= newMidWords[wI].start) { out.push(styleAt[wI]); }
            else { out.push(spaceStyle || (wI < styleAt.length ? styleAt[wI] : (styleAt.length ? styleAt[styleAt.length - 1] : oldStyles[anchor]))); }
        }
    }
    for (i = oldMidEnd; i < oldText.length; i++) { out.push(oldStyles[i]); }
    return { styles: out, method: "outside the changed part, word by word inside it" };
}

// Change the text of a TextDocument and keep mixed character styles. Returns info about what happened.
function mcpSetTextKeepStyles(doc, newText, pieces) {
    var oldText = doc.text;
    var oldStyles = mcpReadCharStyles(doc);
    var mixed = oldStyles ? (mcpStyleRuns(oldStyles).length > 1) : null;
    doc.text = newText;
    if (!mixed || !newText.length) { return { mixed: mixed, method: mixed === null ? "unknown (needs After Effects 24.3+)" : "single style" }; }
    var mapped = mcpMapStyles(oldText, oldStyles, newText, pieces);
    if (!mapped) { return { mixed: true, method: "first character" }; }
    mcpWriteCharStyles(doc, mapped.styles);
    return { mixed: true, method: mapped.method };
}

function setTextStyle(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        if (!(layer instanceof TextLayer)) { throw new Error("Layer '" + layer.name + "' is not a text layer"); }
        var sourceText = layer.property("ADBE Text Properties").property("ADBE Text Document");
        var warnings = [];
        var changed = [];
        var seen = {};

        // Resolve the font to a PostScript name
        var psName = null;
        if (args.font) {
            psName = args.font;
        } else if (args.fontFamily) {
            var style = args.fontStyle || "Regular";
            if (app.fonts && typeof app.fonts.getFontsByFamilyNameAndStyleName === "function") {
                var found = app.fonts.getFontsByFamilyNameAndStyleName(args.fontFamily, style);
                if (!found || found.length === 0) {
                    throw new Error("Font not found: '" + args.fontFamily + "' / '" + style + "'. Use list-fonts to search.");
                }
                psName = found[0].postScriptName;
            } else {
                psName = args.fontFamily.replace(/\s+/g, "") + "-" + style.replace(/\s+/g, "");
                warnings.push("This After Effects version cannot look up fonts by family; guessed PostScript name '" + psName + "'");
            }
        }

        // After Effects accepts any font name and then shows the text as a missing font,
        // so check that the font is installed before applying anything.
        if (psName) {
            if (mcpFontInstalled(psName) === false) {
                var hint = mcpSimilarFonts(psName, 8);
                throw new Error("Font '" + psName + "' is not installed." +
                    (hint.length ? " Similar installed fonts: " + hint.join(", ") + "." : "") +
                    " Use list-fonts to search.");
            }
        }

        var just = null;
        if (args.justification) {
            var justMap = {
                left: ParagraphJustification.LEFT_JUSTIFY,
                center: ParagraphJustification.CENTER_JUSTIFY,
                right: ParagraphJustification.RIGHT_JUSTIFY
            };
            just = justMap[args.justification];
            if (just === undefined) { throw new Error("justification must be left, center or right"); }
        }

        function given(v) { return v !== undefined && v !== null; }
        var hasText = given(args.text);
        var hasStyle = !!psName || given(args.fontSize) || !!args.fillColor || given(args.strokeWidth) || !!args.strokeColor ||
            given(args.strokeOverFill) || given(args.tracking) || given(args.leading) || just !== null || given(args.allCaps) ||
            given(args.smallCaps) || given(args.fauxBold) || given(args.fauxItalic) || given(args.baselineShift);
        var useRange = given(args.characterStart) || given(args.characterEnd) || (args.matchText !== undefined && args.matchText !== null && args.matchText !== "");
        if (useRange && !hasStyle) { throw new Error("characterStart/characterEnd/matchText need at least one style field to apply"); }

        function trySet(target, name, fn) {
            try { fn(target); if (!seen["ok:" + name]) { seen["ok:" + name] = true; changed.push(name); } }
            catch (e) { var w = name + ": " + e.toString(); if (!seen["w:" + w]) { seen["w:" + w] = true; warnings.push(w); } }
        }

        // Character style fields: work on the whole document or on a CharacterRange
        function applyCharStyle(t) {
            if (psName) { trySet(t, "font", function (d) { d.font = psName; }); }
            if (given(args.fontSize)) { trySet(t, "fontSize", function (d) { d.fontSize = args.fontSize; }); }
            if (args.fillColor) {
                var fc = mcpColor(args.fillColor, "fillColor");
                trySet(t, "fillColor", function (d) { d.applyFill = true; d.fillColor = fc; });
            }
            if (given(args.strokeWidth) && args.strokeWidth <= 0) {
                trySet(t, "stroke", function (d) { d.applyStroke = false; });
            } else if (args.strokeColor || given(args.strokeWidth)) {
                trySet(t, "stroke", function (d) {
                    d.applyStroke = true;
                    if (args.strokeColor) { d.strokeColor = mcpColor(args.strokeColor, "strokeColor"); }
                    if (given(args.strokeWidth)) { d.strokeWidth = args.strokeWidth; }
                });
            }
            if (given(args.tracking)) { trySet(t, "tracking", function (d) { d.tracking = args.tracking; }); }
            if (given(args.leading)) {
                trySet(t, "leading", function (d) {
                    if (args.leading <= 0) { d.autoLeading = true; } else { d.autoLeading = false; d.leading = args.leading; }
                });
            }
            if (given(args.allCaps)) { trySet(t, "allCaps", function (d) { d.allCaps = !!args.allCaps; }); }
            if (given(args.smallCaps)) { trySet(t, "smallCaps", function (d) { d.smallCaps = !!args.smallCaps; }); }
            if (given(args.fauxBold)) { trySet(t, "fauxBold", function (d) { d.fauxBold = !!args.fauxBold; }); }
            if (given(args.fauxItalic)) { trySet(t, "fauxItalic", function (d) { d.fauxItalic = !!args.fauxItalic; }); }
            if (given(args.baselineShift)) { trySet(t, "baselineShift", function (d) { d.baselineShift = args.baselineShift; }); }
        }

        // The character ranges to style, in the (possibly new) text
        function rangesFor(text) {
            var res = [];
            if (args.matchText !== undefined && args.matchText !== null && args.matchText !== "") {
                var m = String(args.matchText), from = 0, idx;
                while ((idx = text.indexOf(m, from)) !== -1) { res.push([idx, idx + m.length]); from = idx + m.length; }
                if (!res.length) { throw new Error("matchText '" + m + "' was not found in the text '" + text + "'"); }
                return res;
            }
            var s = given(args.characterStart) ? args.characterStart : 0;
            var e = given(args.characterEnd) ? args.characterEnd : text.length;
            if (s < 0 || e > text.length || s >= e) { throw new Error("Character range " + s + "-" + e + " is outside the text (0-" + text.length + ")"); }
            res.push([s, e]);
            return res;
        }

        var textInfo = null;
        function applyAll(doc) {
            if (hasText) {
                var newText = String(args.text);
                if (doc.text !== newText) {
                    var keep = mcpSetTextKeepStyles(doc, newText, null);
                    if (!seen["ok:text"]) { seen["ok:text"] = true; changed.push("text"); }
                    if (keep.mixed && !textInfo) { textInfo = keep; }
                }
            }
            if (hasStyle) {
                if (useRange) {
                    if (!mcpCanUseRanges(doc)) { throw new Error("Styling part of a text needs After Effects 24.3 or later"); }
                    var ranges = rangesFor(doc.text);
                    for (var r = 0; r < ranges.length; r++) { applyCharStyle(doc.characterRange(ranges[r][0], ranges[r][1])); }
                } else {
                    applyCharStyle(doc);
                }
                // Paragraph settings always apply to the whole text
                if (given(args.strokeOverFill)) { trySet(doc, "strokeOverFill", function (d) { d.strokeOverFill = !!args.strokeOverFill; }); }
                if (just !== null) { trySet(doc, "justification", function (d) { d.justification = just; }); }
            }
            return doc;
        }

        var keysUpdated = 0;
        if (hasText || hasStyle) {
            if (sourceText.numKeys > 0) {
                for (var k = 1; k <= sourceText.numKeys; k++) {
                    sourceText.setValueAtKey(k, applyAll(sourceText.keyValue(k)));
                    keysUpdated++;
                }
            } else {
                sourceText.setValue(applyAll(sourceText.value));
            }
        }

        // Read back what After Effects actually applied
        var doc = sourceText.numKeys > 0 ? sourceText.keyValue(1) : sourceText.value;
        if (psName && !useRange && doc.font !== psName) {
            warnings.push("Font '" + psName + "' is not installed or was substituted; After Effects is using '" + doc.font + "'. Use list-fonts to find an installed font.");
        }
        var justName = "other";
        if (doc.justification === ParagraphJustification.LEFT_JUSTIFY) { justName = "left"; }
        else if (doc.justification === ParagraphJustification.CENTER_JUSTIFY) { justName = "center"; }
        else if (doc.justification === ParagraphJustification.RIGHT_JUSTIFY) { justName = "right"; }

        var current = {
            text: doc.text,
            font: doc.font,
            fontSize: doc.fontSize,
            fillColor: doc.applyFill ? [mcpRound(doc.fillColor[0]), mcpRound(doc.fillColor[1]), mcpRound(doc.fillColor[2])] : null,
            stroke: doc.applyStroke ? { color: [mcpRound(doc.strokeColor[0]), mcpRound(doc.strokeColor[1]), mcpRound(doc.strokeColor[2])], width: doc.strokeWidth } : null,
            tracking: doc.tracking,
            leading: doc.autoLeading ? "auto" : doc.leading,
            justification: justName
        };
        try { current.allCaps = doc.allCaps; current.fauxBold = doc.fauxBold; current.fauxItalic = doc.fauxItalic; } catch (eRead) {}
        var runs = null;
        try { var cs = mcpReadCharStyles(doc); if (cs) { runs = mcpStyleRuns(cs); } } catch (eRuns) {}
        if (runs && runs.length > 1) {
            current.note = "The text has several character styles; the fields above are the first character's";
            current.styleRuns = mcpDescribeRuns(doc, runs);
        }

        var result = {
            status: warnings.length && !changed.length ? "error" : "success",
            message: (hasText || hasStyle) ? (changed.length ? "Text style updated" : "Nothing changed (the text and style were already like this)") : "Nothing to change: current style (read only, the text was not rewritten)",
            layer: layer.name,
            changed: changed,
            keyframesUpdated: keysUpdated,
            warnings: warnings,
            current: current
        };
        if (textInfo) { result.characterStyles = "kept " + textInfo.method; }
        return JSON.stringify(result, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- listFonts: search installed fonts (After Effects 24.0+) ---
// args: query (matches family, style or PostScript name, case-insensitive), limit (default 50)
function listFonts(args) {
    try {
        if (!app.fonts || !app.fonts.allFonts) {
            throw new Error("Font listing needs After Effects 24.0 or later");
        }
        var q = (args.query || "").toLowerCase();
        var limit = args.limit || 50;
        var results = [];
        var total = 0;
        var groups = app.fonts.allFonts;
        for (var g = 0; g < groups.length; g++) {
            var group = groups[g];
            for (var f = 0; f < group.length; f++) {
                var font = group[f];
                var hay = (font.familyName + " " + font.styleName + " " + font.postScriptName).toLowerCase();
                if (q && hay.indexOf(q) === -1) { continue; }
                total++;
                if (results.length < limit) {
                    results.push({ family: font.familyName, style: font.styleName, postScriptName: font.postScriptName });
                }
            }
        }
        return JSON.stringify({ status: "success", query: args.query || "", matches: total, returned: results.length, fonts: results }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- setTrackMatte: use another layer as the track matte of a layer ---
// args: comp/layer target, matteLayerIndex or matteLayerName, matteType (alpha|alphaInverted|luma|lumaInverted|none),
//       hideMatte (default true: turn off the matte layer's video),
//       restoreMatte (default true: show the previous matte layer again when it is removed or replaced)

// The layer currently used as the track matte of layer, or null
function mcpCurrentMatteLayer(comp, layer, modernApi) {
    try {
        if (modernApi) { return layer.trackMatteLayer || null; }
        if (layer.trackMatteType !== TrackMatteType.NO_TRACK_MATTE && layer.index > 1) { return comp.layer(layer.index - 1); }
    } catch (e) {}
    return null;
}

// Cameras and lights cannot have a track matte. (Shape and text layers can, but in ExtendScript
// they are not "instanceof AVLayer", so that test cannot be used.)
function mcpCanHaveMatte(layer) {
    return !(layer instanceof CameraLayer) && !(layer instanceof LightLayer);
}

// True if any layer in comp uses matteLayer as its track matte
function mcpIsUsedAsMatte(comp, matteLayer, modernApi) {
    for (var i = 1; i <= comp.numLayers; i++) {
        var other = comp.layer(i);
        if (other.index === matteLayer.index || !mcpCanHaveMatte(other)) { continue; }
        var m = mcpCurrentMatteLayer(comp, other, modernApi);
        if (m && m.index === matteLayer.index) { return true; }
    }
    return false;
}

function setTrackMatte(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        if (!mcpCanHaveMatte(layer)) { throw new Error("Layer '" + layer.name + "' cannot have a track matte (cameras and lights cannot)"); }

        var typeName = args.matteType || "alpha";
        var typeMap = {
            alpha: TrackMatteType.ALPHA,
            alphaInverted: TrackMatteType.ALPHA_INVERTED,
            luma: TrackMatteType.LUMA,
            lumaInverted: TrackMatteType.LUMA_INVERTED,
            none: TrackMatteType.NO_TRACK_MATTE
        };
        var type = typeMap[typeName];
        if (type === undefined) { throw new Error("matteType must be alpha, alphaInverted, luma, lumaInverted or none"); }
        var modernApi = (typeof layer.setTrackMatte === "function");
        var method = modernApi ? "setTrackMatte" : "trackMatteType (legacy: matte must sit directly above)";
        var matte = null;
        var previousMatte = mcpCurrentMatteLayer(comp, layer, modernApi);

        if (typeName === "none") {
            if (modernApi && typeof layer.removeTrackMatte === "function") { layer.removeTrackMatte(); }
            else { layer.trackMatteType = TrackMatteType.NO_TRACK_MATTE; }
        } else {
            matte = mcpFindLayer(comp, { layerIndex: args.matteLayerIndex, layerName: args.matteLayerName });
            if (matte.index === layer.index) { throw new Error("A layer cannot be its own track matte"); }
            if (modernApi) {
                layer.setTrackMatte(matte, type);
            } else {
                if (matte.index !== layer.index - 1) {
                    throw new Error("This After Effects version needs the matte layer directly above the target (at index " + (layer.index - 1) + "); move it there first");
                }
                layer.trackMatteType = type;
            }
            if (args.hideMatte !== false) { matte.enabled = false; }
        }

        // The previous matte was hidden when it became a matte: show it again once it no longer
        // mattes anything (matte removed or replaced), unless restoreMatte is false.
        var restored = null;
        if (previousMatte && args.restoreMatte !== false && (!matte || previousMatte.index !== matte.index)) {
            if (!previousMatte.enabled && !mcpIsUsedAsMatte(comp, previousMatte, modernApi)) {
                previousMatte.enabled = true;
                restored = previousMatte.name;
            }
        }

        var reverse = {};
        for (var n in typeMap) { if (typeMap.hasOwnProperty(n)) { reverse[typeMap[n]] = n; } }
        var currentMatte = null;
        try { if (layer.trackMatteLayer) { currentMatte = { name: layer.trackMatteLayer.name, index: layer.trackMatteLayer.index, videoEnabled: layer.trackMatteLayer.enabled }; } } catch (eRead) {}
        if (!currentMatte && matte && !modernApi) { currentMatte = { name: matte.name, index: matte.index, videoEnabled: matte.enabled }; }

        // With the modern API, removing the matte clears trackMatteLayer but leaves trackMatteType
        // at its old value, so report "none" whenever there is no matte layer.
        var currentType = reverse[layer.trackMatteType] || String(layer.trackMatteType);
        if (modernApi && !currentMatte) { currentType = "none"; }

        return JSON.stringify({
            status: "success",
            message: typeName === "none" ? "Track matte removed" : "Track matte set",
            layer: { name: layer.name, index: layer.index },
            matteType: currentType,
            matte: currentMatte,
            previousMatteShownAgain: restored,
            method: method
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// Blending mode names (camelCase) and the BlendingMode keys to try for each, in order.
// After Effects spells one of them "SILHOUETE_ALPHA", so both spellings are listed.
var MCP_BLEND_MODES = {
    normal: ["NORMAL"], dissolve: ["DISSOLVE"], dancingDissolve: ["DANCING_DISSOLVE"],
    darken: ["DARKEN"], multiply: ["MULTIPLY"], colorBurn: ["COLOR_BURN"], classicColorBurn: ["CLASSIC_COLOR_BURN"],
    linearBurn: ["LINEAR_BURN"], darkerColor: ["DARKER_COLOR"],
    add: ["ADD"], lighten: ["LIGHTEN"], screen: ["SCREEN"], colorDodge: ["COLOR_DODGE"],
    classicColorDodge: ["CLASSIC_COLOR_DODGE"], linearDodge: ["LINEAR_DODGE"], lighterColor: ["LIGHTER_COLOR"],
    overlay: ["OVERLAY"], softLight: ["SOFT_LIGHT"], hardLight: ["HARD_LIGHT"], linearLight: ["LINEAR_LIGHT"],
    vividLight: ["VIVID_LIGHT"], pinLight: ["PIN_LIGHT"], hardMix: ["HARD_MIX"],
    difference: ["DIFFERENCE"], classicDifference: ["CLASSIC_DIFFERENCE"], exclusion: ["EXCLUSION"],
    subtract: ["SUBTRACT"], divide: ["DIVIDE"],
    hue: ["HUE"], saturation: ["SATURATION"], color: ["COLOR"], luminosity: ["LUMINOSITY"],
    stencilAlpha: ["STENCIL_ALPHA"], stencilLuma: ["STENCIL_LUMA"],
    silhouetteAlpha: ["SILHOUETTE_ALPHA", "SILHOUETE_ALPHA"], silhouetteLuma: ["SILHOUETTE_LUMA", "SILHOUETE_LUMA"],
    alphaAdd: ["ALPHA_ADD"], luminescentPremul: ["LUMINESCENT_PREMUL"]
};

function mcpBlendModeValue(name) {
    var keys = MCP_BLEND_MODES[name];
    if (!keys) { return undefined; }
    for (var i = 0; i < keys.length; i++) {
        if (BlendingMode[keys[i]] !== undefined) { return BlendingMode[keys[i]]; }
    }
    return undefined;
}

function mcpBlendModeName(value) {
    for (var n in MCP_BLEND_MODES) {
        if (MCP_BLEND_MODES.hasOwnProperty(n) && mcpBlendModeValue(n) === value) { return n; }
    }
    return String(value);
}

// --- setBlendingMode: set the blending (transfer) mode of a layer ---
// args: comp/layer target, mode (camelCase name, e.g. "screen", "softLight")
function setBlendingMode(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        if (!mcpCanHaveMatte(layer)) { throw new Error("Layer '" + layer.name + "' has no blending mode (cameras and lights do not)"); }
        var mode = args.mode || "normal";
        var value = mcpBlendModeValue(mode);
        if (value === undefined) {
            var names = [];
            for (var n in MCP_BLEND_MODES) { if (MCP_BLEND_MODES.hasOwnProperty(n) && mcpBlendModeValue(n) !== undefined) { names.push(n); } }
            throw new Error("Unknown or unsupported blending mode '" + mode + "'. Available: " + names.join(", "));
        }
        var before = mcpBlendModeName(layer.blendingMode);
        layer.blendingMode = value;
        return JSON.stringify({
            status: "success",
            message: "Blending mode set",
            layer: { name: layer.name, index: layer.index },
            previous: before,
            blendingMode: mcpBlendModeName(layer.blendingMode)
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- precomposeLayers: move layers into a new composition ---
// args: comp target, layerIndices and/or layerNames (arrays), name, moveAllAttributes (default true;
//       false keeps effects/masks/keyframes on the precomp layer, only allowed for a single layer)
function precomposeLayers(args) {
    try {
        var comp = mcpFindComp(args);
        var indices = [];
        var seen = {};
        var i;
        if (args.layerIndices) {
            for (i = 0; i < args.layerIndices.length; i++) {
                var li = args.layerIndices[i];
                if (li < 1 || li > comp.numLayers) { throw new Error("Layer index out of bounds: " + li); }
                if (!seen[li]) { seen[li] = true; indices.push(li); }
            }
        }
        if (args.layerNames) {
            for (i = 0; i < args.layerNames.length; i++) {
                var found = mcpFindLayer(comp, { layerName: args.layerNames[i] });
                if (!seen[found.index]) { seen[found.index] = true; indices.push(found.index); }
            }
        }
        if (indices.length === 0) { throw new Error("Specify layerIndices or layerNames"); }
        indices.sort(function (a, b) { return a - b; });

        var moveAll = (args.moveAllAttributes !== false);
        if (!moveAll && indices.length > 1) {
            throw new Error("moveAllAttributes: false only works with a single layer");
        }

        var movedNames = [];
        for (i = 0; i < indices.length; i++) { movedNames.push(comp.layer(indices[i]).name); }
        var name = args.name || (movedNames.length === 1 ? movedNames[0] + " Comp" : "Precomp");

        var newComp = comp.layers.precompose(indices, name, moveAll);

        // Where the new comp sits in the project panel (usable as compIndex) and its layer in the parent
        var projectIndex = null;
        for (i = 1; i <= app.project.numItems; i++) {
            if (app.project.item(i) === newComp || app.project.item(i).id === newComp.id) { projectIndex = i; break; }
        }
        var precompLayer = null;
        for (i = 1; i <= comp.numLayers; i++) {
            var l = comp.layer(i);
            if (l.source && l.source.id === newComp.id) { precompLayer = { name: l.name, index: l.index }; break; }
        }

        return JSON.stringify({
            status: "success",
            message: "Precomposed " + indices.length + " layer(s)",
            movedLayers: movedNames,
            newComp: {
                name: newComp.name,
                id: newComp.id,
                compIndex: projectIndex,
                width: newComp.width,
                height: newComp.height,
                duration: newComp.duration,
                numLayers: newComp.numLayers
            },
            layerInParent: precompLayer,
            parentComp: comp.name,
            moveAllAttributes: moveAll
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

function mcpLayerPosition(layer) {
    try {
        var p = layer.property("ADBE Transform Group").property("ADBE Position").value;
        var out = [];
        for (var i = 0; i < p.length; i++) { out.push(mcpRound(p[i])); }
        return out;
    } catch (e) { return null; }
}

// --- setParent: parent a layer to another layer, or remove its parent ---
// args: comp/layer target, parentLayerIndex or parentLayerName (omit both, or unparent: true, to remove),
//       keepTransform (default true: the layer stays where it is, like dragging the pick whip;
//       false: its transform values are kept and it jumps relative to the parent)
function setParent(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        var wantsParent = !args.unparent && (args.parentLayerIndex !== undefined || args.parentLayerName);
        var parent = null;
        if (wantsParent) {
            parent = mcpFindLayer(comp, { layerIndex: args.parentLayerIndex, layerName: args.parentLayerName });
            if (parent.index === layer.index) { throw new Error("A layer cannot be its own parent"); }
            // Refuse loops (the parent, or one of its parents, is this layer)
            var p = parent;
            while (p) {
                if (p.index === layer.index) {
                    throw new Error("'" + parent.name + "' is already a child of '" + layer.name + "'; parenting would create a loop");
                }
                p = p.parent;
            }
        }

        var before = { parent: layer.parent ? layer.parent.name : null, position: mcpLayerPosition(layer) };
        var keep = (args.keepTransform !== false);
        if (keep) {
            layer.parent = parent; // After Effects converts the transform so the layer does not move
        } else {
            layer.setParentWithJump(parent); // transform values stay as they are, so the layer jumps
        }

        return JSON.stringify({
            status: "success",
            message: parent ? "Parent set" : "Parent removed",
            layer: { name: layer.name, index: layer.index },
            parent: layer.parent ? { name: layer.parent.name, index: layer.parent.index } : null,
            keepTransform: keep,
            before: before,
            position: mcpLayerPosition(layer)
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// Marker property of a layer (layerIndex/layerName given) or of the composition (AE 2023+)
function mcpMarkerTarget(args) {
    var comp = mcpFindComp(args);
    if ((args.layerIndex !== undefined && args.layerIndex !== null) || args.layerName) {
        var layer = mcpFindLayer(comp, args);
        return { comp: comp, prop: layer.property("ADBE Marker"), owner: "layer '" + layer.name + "'" };
    }
    if (!comp.markerProperty) { throw new Error("Composition markers need After Effects 2023 or later; pass a layer to use layer markers"); }
    return { comp: comp, prop: comp.markerProperty, owner: "composition '" + comp.name + "'" };
}

function mcpMarkerInfo(prop, k, comp) {
    var mv = prop.keyValue(k);
    var t = prop.keyTime(k);
    var info = { index: k, time: mcpRound(t), frame: Math.round(t / comp.frameDuration), comment: mv.comment, duration: mcpRound(mv.duration) };
    try { info.label = mv.label; } catch (e1) {}
    if (mv.chapter) { info.chapter = mv.chapter; }
    if (mv.url) { info.url = mv.url; }
    try { if (mv.protectedRegion) { info.protectedRegion = true; } } catch (e2) {}
    return info;
}

// --- addMarker: add a marker to a composition or a layer ---
// args: comp target, optional layer target, time (seconds; default current time), comment, duration,
//       label (0-16), chapter, url, protectedRegion. A marker already at that time is replaced.
function addMarker(args) {
    try {
        var target = mcpMarkerTarget(args);
        var comp = target.comp;
        var t = (args.time !== undefined && args.time !== null) ? args.time : comp.time;
        if (t < 0 || t > comp.duration) { throw new Error("Time " + t + "s is outside the composition (0 - " + comp.duration + "s)"); }

        var mv = new MarkerValue(args.comment || "");
        if (args.duration) { mv.duration = args.duration; }
        if (args.chapter) { mv.chapter = args.chapter; }
        if (args.url) { mv.url = args.url; }
        var warnings = [];
        if (args.label !== undefined) {
            try { mv.label = args.label; } catch (e1) { warnings.push("label: " + e1.toString()); }
        }
        if (args.protectedRegion) {
            try { mv.protectedRegion = true; } catch (e2) { warnings.push("protectedRegion: " + e2.toString()); }
        }

        target.prop.setValueAtTime(t, mv);
        var k = target.prop.nearestKeyIndex(t);

        return JSON.stringify({
            status: "success",
            message: "Marker added to " + target.owner,
            marker: mcpMarkerInfo(target.prop, k, comp),
            totalMarkers: target.prop.numKeys,
            warnings: warnings
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- listMarkers: list the markers of a composition or a layer ---
function listMarkers(args) {
    try {
        var target = mcpMarkerTarget(args);
        var markers = [];
        for (var k = 1; k <= target.prop.numKeys; k++) { markers.push(mcpMarkerInfo(target.prop, k, target.comp)); }
        return JSON.stringify({ status: "success", owner: target.owner, count: markers.length, markers: markers }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- deleteMarker: remove markers of a composition or a layer ---
// args: comp target, optional layer target, and one of: markerIndex, time (seconds), comment (exact), all: true
function deleteMarker(args) {
    try {
        var target = mcpMarkerTarget(args);
        var prop = target.prop;
        var toRemove = [];
        var k;
        if (args.all) {
            for (k = 1; k <= prop.numKeys; k++) { toRemove.push(k); }
        } else if (args.markerIndex !== undefined && args.markerIndex !== null) {
            if (args.markerIndex < 1 || args.markerIndex > prop.numKeys) { throw new Error("Marker index out of range: " + args.markerIndex + " (there are " + prop.numKeys + ")"); }
            toRemove.push(args.markerIndex);
        } else if (args.time !== undefined && args.time !== null) {
            var half = target.comp.frameDuration / 2;
            for (k = 1; k <= prop.numKeys; k++) { if (Math.abs(prop.keyTime(k) - args.time) <= half) { toRemove.push(k); } }
        } else if (args.comment !== undefined) {
            for (k = 1; k <= prop.numKeys; k++) { if (prop.keyValue(k).comment === args.comment) { toRemove.push(k); } }
        } else {
            throw new Error("Specify markerIndex, time, comment or all: true");
        }
        if (toRemove.length === 0) { throw new Error("No matching marker on " + target.owner); }

        var removed = [];
        // Remove from the last index down so the remaining indices stay valid
        for (var r = toRemove.length - 1; r >= 0; r--) {
            removed.unshift(mcpMarkerInfo(prop, toRemove[r], target.comp));
            prop.removeKey(toRemove[r]);
        }
        return JSON.stringify({ status: "success", message: "Removed " + removed.length + " marker(s) from " + target.owner, removed: removed, remaining: prop.numKeys }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// Describe a layer's kind
function mcpLayerKind(layer) {
    if (layer instanceof TextLayer) { return "text"; }
    if (layer instanceof ShapeLayer) { return "shape"; }
    if (layer instanceof CameraLayer) { return "camera"; }
    if (layer instanceof LightLayer) { return "light"; }
    if (layer.nullLayer) { return "null"; }
    if (layer.adjustmentLayer) { return "adjustment"; }
    var src = null;
    try { src = layer.source; } catch (e) {}
    if (src instanceof CompItem) { return "precomp"; }
    if (src instanceof FootageItem) {
        try { if (src.mainSource instanceof SolidSource) { return "solid"; } } catch (e2) {}
        return "footage";
    }
    return "other";
}

function mcpShorten(s, max) {
    s = String(s);
    return s.length > max ? s.substring(0, max) + "..." : s;
}

// Read-only description of a text layer's Source Text
function mcpTextInfo(layer, maxKeys) {
    var st = layer.property("ADBE Text Properties").property("ADBE Text Document");
    var doc = st.value;
    var info = { text: doc.text };
    try { info.font = doc.font; info.fontSize = mcpRound(doc.fontSize); } catch (e) {}
    try { info.allCaps = doc.allCaps; } catch (e1) {}
    try {
        var cs = mcpReadCharStyles(doc);
        if (cs) {
            var runs = mcpStyleRuns(cs);
            if (runs.length > 1) { info.styleRuns = mcpDescribeRuns(doc, runs); }
        }
    } catch (eR) {}
    if (st.numKeys > 0) {
        info.sourceTextKeyframes = [];
        var n = Math.min(st.numKeys, maxKeys);
        for (var k = 1; k <= n; k++) {
            info.sourceTextKeyframes.push({ index: k, time: mcpRound(st.keyTime(k)), text: st.keyValue(k).text });
        }
        if (st.numKeys > n) { info.moreKeyframes = st.numKeys - n; }
    }
    try {
        if (st.expression && st.expression !== "") {
            info.expression = mcpShorten(st.expression, 400);
            info.expressionEnabled = st.expressionEnabled;
            try { info.textWithExpression = st.valueAtTime(layer.containingComp.time, false).text; } catch (e3) {}
        }
    } catch (e2) {}
    return info;
}

// --- inspectLayers: read-only details of a composition's layers (text content, precomp sources, timing) ---
// args: comp target, optional layerIndex|layerName for one layer, depth (precomp levels to open,
//       default 0, max 3), textOnly (keep only text layers and precomps that lead to text)
function inspectLayers(args) {
    try {
        var comp = mcpFindComp(args);
        var depth = Math.max(0, Math.min(3, args.depth === undefined ? 0 : args.depth));
        var hasOne = (args.layerIndex !== undefined && args.layerIndex !== null) || args.layerName;
        var only = hasOne ? mcpFindLayer(comp, args) : null;

        function describeComp(c, level) {
            var out = [];
            for (var i = 1; i <= c.numLayers; i++) {
                var layer = c.layer(i);
                if (only && level === 0 && layer.index !== only.index) { continue; }
                var kind = mcpLayerKind(layer);
                var d = {
                    index: layer.index,
                    name: layer.name,
                    kind: kind,
                    enabled: layer.enabled,
                    startTime: mcpRound(layer.startTime),
                    inPoint: mcpRound(layer.inPoint),
                    outPoint: mcpRound(layer.outPoint)
                };
                try { if (layer.stretch !== 100) { d.stretch = layer.stretch; } } catch (eS) {}
                if (layer.parent) { d.parent = layer.parent.name + " (" + layer.parent.index + ")"; }
                try { if (layer.isTrackMatte) { d.isTrackMatte = true; } } catch (eTm) {}
                try { var ml = mcpCurrentMatteLayer(layer); if (ml) { d.trackMatte = ml.name; } } catch (eM) {}
                if (kind === "text") {
                    d.textInfo = mcpTextInfo(layer, 50);
                }
                if (kind === "precomp") {
                    var src = layer.source;
                    d.source = { name: src.name, id: src.id, width: src.width, height: src.height };
                    try { if (layer.collapseTransformation) { d.collapseTransformation = true; } } catch (eC) {}
                    try { if (layer.timeRemapEnabled) { d.timeRemapEnabled = true; } } catch (eR) {}
                    if (level < depth) { d.layers = describeComp(src, level + 1); }
                }
                if (args.textOnly && kind !== "text") {
                    // Keep a precomp only if it was opened and contains text, or was not opened at all
                    var keepIt = (kind === "precomp") && (!d.layers || d.layers.length > 0);
                    if (!keepIt) { continue; }
                }
                out.push(d);
            }
            return out;
        }

        return JSON.stringify({
            status: "success",
            composition: { name: comp.name, id: comp.id, width: comp.width, height: comp.height, duration: mcpRound(comp.duration), frameRate: comp.frameRate, time: mcpRound(comp.time), numLayers: comp.numLayers },
            note: "A precomp layer shows its source at (comp time - startTime)",
            layers: describeComp(comp, 0)
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// Does this text have more than one character style? (AE 24.3+; null when it cannot tell)
function mcpHasMixedStyles(doc) {
    try {
        if (typeof doc.characterRange !== "function" || doc.text.length < 2) { return false; }
        var cr = doc.characterRange(0, doc.text.length);
        var props = ["font", "fontSize", "fillColor", "strokeColor", "strokeWidth", "tracking", "fauxBold", "fauxItalic", "allCaps", "baselineShift", "applyFill", "applyStroke"];
        for (var i = 0; i < props.length; i++) {
            var v;
            try { v = cr[props[i]]; } catch (e) { continue; }
            if (v === undefined) { return true; }
        }
        return false;
    } catch (e2) {
        return null;
    }
}

// Replace every occurrence of find in s; returns { text, count }
function mcpReplaceAll(s, find, repl, caseSensitive) {
    var hay = caseSensitive ? s : s.toLowerCase();
    var needle = caseSensitive ? find : find.toLowerCase();
    var out = "", pos = 0, count = 0, idx;
    while ((idx = hay.indexOf(needle, pos)) !== -1) {
        out += s.substring(pos, idx) + repl;
        pos = idx + needle.length;
        count++;
    }
    return { text: out + s.substring(pos), count: count };
}
// Like mcpReplaceAll, but also returns the replaced segments for mcpSetTextKeepStyles
function mcpReplacePieces(s, find, repl, caseSensitive) {
    var hay = caseSensitive ? s : s.toLowerCase();
    var needle = caseSensitive ? find : find.toLowerCase();
    var out = "", pos = 0, idx, pieces = [];
    while ((idx = hay.indexOf(needle, pos)) !== -1) {
        out += s.substring(pos, idx) + repl;
        pieces.push({ oldStart: idx, oldEnd: idx + needle.length, newText: repl });
        pos = idx + needle.length;
    }
    return { text: out + s.substring(pos), count: pieces.length, pieces: pieces };
}

// --- replaceText: find text layers by their content (in nested precomps too) and replace it ---
// args: find, replace, match ("contains" replaces each occurrence, "exact" only whole texts equal to find),
//       caseSensitive (default true), compName/compIndex (search that comp and the precomps inside it;
//       default the whole project), includeDisabled (default true), renameLayers (default true: a layer
//       whose name equals its old text is renamed to the new text), dryRun (only list matches).
//       Mixed character styles are kept (see mcpSetTextKeepStyles); force is no longer needed.
function replaceText(args) {
    try {
        if (args.find === undefined || args.find === null || String(args.find) === "") { throw new Error("find is required"); }
        if (args.replace === undefined || args.replace === null) { throw new Error("replace is required (use \"\" to delete)"); }
        var find = String(args.find);
        var repl = String(args.replace);
        var match = args.match || "contains";
        if (match !== "contains" && match !== "exact") { throw new Error("match must be contains or exact"); }
        var caseSensitive = args.caseSensitive !== false;
        var includeDisabled = args.includeDisabled !== false;
        var renameLayers = args.renameLayers !== false;
        var dryRun = !!args.dryRun;

        // Which comps to search
        var comps = [];
        var seenComp = {};
        function addComp(c) {
            if (seenComp[c.id]) { return; }
            seenComp[c.id] = true;
            comps.push(c);
            for (var i = 1; i <= c.numLayers; i++) {
                var src = null;
                try { src = c.layer(i).source; } catch (e) {}
                if (src instanceof CompItem) { addComp(src); }
            }
        }
        var scope = "project";
        if ((args.compIndex !== undefined && args.compIndex !== null) || args.compName) {
            var root = mcpFindComp(args);
            addComp(root);
            scope = "composition '" + root.name + "' and its precomps";
        } else {
            for (var p = 1; p <= app.project.numItems; p++) {
                var it = app.project.item(p);
                if (it instanceof CompItem && !seenComp[it.id]) { seenComp[it.id] = true; comps.push(it); }
            }
        }

        function apply(oldText) {
            if (match === "exact") {
                var same = caseSensitive ? (oldText === find) : (oldText.toLowerCase() === find.toLowerCase());
                return same ? { text: repl, count: 1, pieces: null } : { text: oldText, count: 0 };
            }
            return mcpReplacePieces(oldText, find, repl, caseSensitive);
        }

        var changes = [], skipped = [];
        var layersChanged = 0, occurrences = 0;

        for (var ci = 0; ci < comps.length; ci++) {
            var comp = comps[ci];
            for (var li = 1; li <= comp.numLayers; li++) {
                var layer = comp.layer(li);
                if (!(layer instanceof TextLayer)) { continue; }
                if (!includeDisabled && !layer.enabled) { continue; }
                var st = layer.property("ADBE Text Properties").property("ADBE Text Document");

                // Collect the values to change: each Source Text keyframe, or the static value
                var targets = [];
                if (st.numKeys > 0) {
                    for (var k = 1; k <= st.numKeys; k++) { targets.push({ key: k, doc: st.keyValue(k) }); }
                } else {
                    targets.push({ key: 0, doc: st.value });
                }

                var where = { composition: comp.name, layerIndex: layer.index, layerName: layer.name };
                var users = [];
                try { for (var u = 0; u < comp.usedIn.length; u++) { users.push(comp.usedIn[u].name); } } catch (eU) {}

                var planned = [];
                for (var t = 0; t < targets.length; t++) {
                    var oldText = targets[t].doc.text;
                    var r = apply(oldText);
                    if (r.count > 0 && r.text !== oldText) {
                        planned.push({ target: targets[t], before: oldText, after: r.text, count: r.count, pieces: r.pieces });
                    }
                }
                if (!planned.length) { continue; }

                var reason = null;
                if (layer.locked) { reason = "layer is locked"; }
                var mixed = false;
                for (var m = 0; m < planned.length && !reason; m++) {
                    if (mcpHasMixedStyles(planned[m].target.doc) === true) { mixed = true; }
                }
                // Mixed character styles are kept: unchanged characters keep their own style and the
                // new text takes the style of the text it replaces (needs After Effects 24.3+)

                for (var q = 0; q < planned.length; q++) {
                    var item = {
                        composition: where.composition,
                        layerIndex: where.layerIndex,
                        layerName: where.layerName,
                        before: planned[q].before,
                        after: planned[q].after,
                        occurrences: planned[q].count
                    };
                    if (planned[q].target.key) { item.sourceTextKeyframe = planned[q].target.key; item.time = mcpRound(st.keyTime(planned[q].target.key)); }
                    if (!layer.enabled) { item.layerDisabled = true; }
                    if (users.length) { item.compUsedIn = users; }
                    try { if (st.expression && st.expression !== "") { item.hasExpression = true; } } catch (eE) {}
                    if (mixed) { item.mixedStyles = true; item.characterStyles = planned[q].pieces ? "kept around the replaced text" : "kept word by word when the word count is the same, otherwise the first character's"; }
                    if (reason) { item.skipped = reason; skipped.push(item); } else { changes.push(item); }
                }
                if (reason || dryRun) { continue; }

                // After Effects renames auto-named text layers by itself; only a name that stays
                // fixed after the change needs renaming, so remember it first
                var nameBefore = layer.name;
                for (var w = 0; w < planned.length; w++) {
                    var doc = planned[w].target.doc;
                    mcpSetTextKeepStyles(doc, planned[w].after, planned[w].pieces);
                    if (planned[w].target.key) { st.setValueAtKey(planned[w].target.key, doc); } else { st.setValue(doc); }
                    occurrences += planned[w].count;
                }
                layersChanged++;

                // Rename a layer whose name was its (first) text
                if (renameLayers && layer.name === nameBefore) {
                    var firstBefore = planned[0].before;
                    var trimmed = String(firstBefore).replace(/[\r\n]+/g, " ").replace(/^\s+|\s+$/g, "");
                    if (nameBefore === firstBefore || nameBefore === trimmed) {
                        var newName = String(planned[0].after).replace(/[\r\n]+/g, " ").replace(/^\s+|\s+$/g, "");
                        if (newName !== "") {
                            layer.name = newName;
                            for (var rn = changes.length - planned.length; rn < changes.length; rn++) { changes[rn].renamedTo = newName; }
                        }
                    }
                }
            }
        }

        var msg;
        if (dryRun) {
            msg = "Dry run: " + changes.length + " match(es) would change" + (skipped.length ? ", " + skipped.length + " would be skipped" : "");
        } else {
            msg = "Replaced " + occurrences + " occurrence(s) in " + layersChanged + " text layer(s)" + (skipped.length ? ", skipped " + skipped.length : "");
        }
        if (!changes.length && !skipped.length) { msg = "No text layer contains '" + find + "' in the " + scope; }

        return JSON.stringify({
            status: (!changes.length && !skipped.length) ? "error" : "success",
            message: msg,
            dryRun: dryRun,
            scope: scope,
            compsSearched: comps.length,
            changes: changes,
            skipped: skipped
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// Map points from a layer's own space to its composition's space (parents, anchor, scale, rotation,
// 3D camera included) by evaluating toComp() in a temporary Point Control. Returns null when the
// layer cannot take effects (camera, light, locked).
function mcpToComp(layer, points, time) {
    if (layer.locked) { return null; }
    var effects = null;
    try { effects = layer.property("ADBE Effect Parade"); } catch (e) {}
    if (!effects || !effects.canAddProperty("ADBE Point Control")) { return null; }
    var fx = effects.addProperty("ADBE Point Control");
    var out = [];
    try {
        fx.name = "__mcp_measure__";
        var prop = fx.property(1);
        for (var i = 0; i < points.length; i++) {
            prop.expression = "toComp([" + points[i][0] + "," + points[i][1] + "])";
            var v = prop.valueAtTime(time, false);
            out.push([v[0], v[1]]);
        }
    } finally {
        try { fx.remove(); } catch (eR) {}
    }
    return out;
}

function mcpRectCorners(r) {
    return [[r.left, r.top], [r.left + r.width, r.top], [r.left + r.width, r.top + r.height], [r.left, r.top + r.height]];
}

function mcpBox(points) {
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (var i = 0; i < points.length; i++) {
        minX = Math.min(minX, points[i][0]); maxX = Math.max(maxX, points[i][0]);
        minY = Math.min(minY, points[i][1]); maxY = Math.max(maxY, points[i][1]);
    }
    if (minX === Infinity) { return null; }
    return {
        left: mcpRound(minX), top: mcpRound(minY), right: mcpRound(maxX), bottom: mcpRound(maxY),
        width: mcpRound(maxX - minX), height: mcpRound(maxY - minY),
        centerX: mcpRound((minX + maxX) / 2), centerY: mcpRound((minY + maxY) / 2)
    };
}

// Visible content of a precomp layer, in the precomp's own space, at the precomp's time
function mcpPrecompContentPoints(layer, time, includeExtents, textOnly, warnings) {
    var src = layer.source;
    var st = time - layer.startTime;
    try { if (layer.stretch && layer.stretch !== 100) { st = st * 100 / layer.stretch; } } catch (eS) {}
    try { if (layer.timeRemapEnabled) { st = layer.property("ADBE Time Remapping").valueAtTime(time, false); } } catch (eT) {}
    var pts = [];
    var used = [];
    for (var i = 1; i <= src.numLayers; i++) {
        var l = src.layer(i);
        if (!l.enabled) { continue; }
        try { if (l.guideLayer) { continue; } } catch (eG) {}
        if (l instanceof CameraLayer || l instanceof LightLayer) { continue; }
        try { if (l.nullLayer || l.adjustmentLayer) { continue; } } catch (eN) {}
        if (textOnly && !(l instanceof TextLayer)) { continue; }
        if (st < l.inPoint || st >= l.outPoint) { continue; }
        var r;
        try { r = l.sourceRectAtTime(st, includeExtents); } catch (eR) { continue; }
        if (!r || (r.width === 0 && r.height === 0)) { continue; }
        var mapped = mcpToComp(l, mcpRectCorners(r), st);
        if (!mapped) { warnings.push("Could not map layer '" + l.name + "' inside '" + src.name + "' (locked?)"); continue; }
        pts = pts.concat(mapped);
        used.push(l.name);
    }
    // Without collapse transformations the precomp is clipped to its own frame
    var collapsed = false;
    try { collapsed = layer.collapseTransformation; } catch (eC) {}
    if (!collapsed && pts.length) {
        var b = mcpBox(pts);
        var l0 = Math.max(0, b.left), t0 = Math.max(0, b.top), r0 = Math.min(src.width, b.right), b0 = Math.min(src.height, b.bottom);
        pts = (r0 > l0 && b0 > t0) ? [[l0, t0], [r0, t0], [r0, b0], [l0, b0]] : [];
    }
    return { points: pts, layers: used, sourceTime: mcpRound(st) };
}

// --- measureLayers: size and position of text (or any) layers as they appear in the comp ---
// args: comp target; layerIndex|layerName, or layerIndices / layerNames, or nothing = all enabled
//       text layers; timeInSeconds (default current time); includeExtents (stroke, shadow...);
//       precompContent (default true: a precomp layer is measured by its visible content, not
//       its frame); precompTextOnly (only text inside precomps)
function measureLayers(args) {
    try {
        var comp = mcpFindComp(args);
        var time = (args.timeInSeconds !== undefined && args.timeInSeconds !== null) ? args.timeInSeconds : comp.time;
        var includeExtents = !!args.includeExtents;
        var precompContent = args.precompContent !== false;
        var warnings = [];

        var targets = [];
        function addTarget(l) { for (var t = 0; t < targets.length; t++) { if (targets[t] === l) { return; } } targets.push(l); }
        if ((args.layerIndex !== undefined && args.layerIndex !== null) || args.layerName) { addTarget(mcpFindLayer(comp, args)); }
        var i;
        if (args.layerIndices) { for (i = 0; i < args.layerIndices.length; i++) { addTarget(mcpFindLayer(comp, { layerIndex: args.layerIndices[i] })); } }
        if (args.layerNames) { for (i = 0; i < args.layerNames.length; i++) { addTarget(mcpFindLayer(comp, { layerName: args.layerNames[i] })); } }
        if (!targets.length) {
            for (i = 1; i <= comp.numLayers; i++) { if (comp.layer(i) instanceof TextLayer && comp.layer(i).enabled) { targets.push(comp.layer(i)); } }
            if (!targets.length) { throw new Error("No enabled text layers in '" + comp.name + "'; name the layers to measure"); }
        }

        var results = [];
        app.beginUndoGroup("MCP Measure");
        try {
            for (var n = 0; n < targets.length; n++) {
                var layer = targets[n];
                var kind = mcpLayerKind(layer);
                var item = { index: layer.index, name: layer.name, kind: kind };
                if (layer instanceof TextLayer) {
                    try { item.text = layer.property("ADBE Text Properties").property("ADBE Text Document").valueAtTime(time, false).text; } catch (eTx) {}
                }
                if (time < layer.inPoint || time >= layer.outPoint) { item.note = "Layer is not active at this time"; }
                if (layer instanceof CameraLayer || layer instanceof LightLayer) { item.error = "Cameras and lights have no size"; results.push(item); continue; }

                var compPts = null;
                if (kind === "precomp" && precompContent) {
                    var c = mcpPrecompContentPoints(layer, time, includeExtents, !!args.precompTextOnly, warnings);
                    item.measured = "precomp content" + (c.layers.length ? ": " + c.layers.join(", ") : " (nothing visible)");
                    item.sourceTime = c.sourceTime;
                    if (c.points.length) {
                        item.layerSpace = mcpBox(c.points);
                        compPts = mcpToComp(layer, c.points, time);
                    }
                } else {
                    var r = layer.sourceRectAtTime(time, includeExtents);
                    item.layerSpace = { left: mcpRound(r.left), top: mcpRound(r.top), width: mcpRound(r.width), height: mcpRound(r.height) };
                    compPts = mcpToComp(layer, mcpRectCorners(r), time);
                }
                if (compPts) {
                    item.comp = mcpBox(compPts);
                } else if (item.layerSpace) {
                    item.comp = null;
                    warnings.push("'" + layer.name + "': only its own (layer) space could be measured" + (layer.locked ? " because it is locked" : ""));
                }
                if (layer.parent) { item.parent = layer.parent.name; }
                results.push(item);
            }
        } finally {
            app.endUndoGroup();
        }

        // Left-to-right order with the horizontal gap between neighbours
        var placed = [];
        for (var p = 0; p < results.length; p++) { if (results[p].comp) { placed.push(results[p]); } }
        placed.sort(function (a, b) { return a.comp.left - b.comp.left; });
        var gaps = [];
        for (var g = 1; g < placed.length; g++) {
            gaps.push({ from: placed[g - 1].name, to: placed[g].name, gap: mcpRound(placed[g].comp.left - placed[g - 1].comp.right) });
        }
        var all = [];
        for (var q = 0; q < placed.length; q++) { all = all.concat([[placed[q].comp.left, placed[q].comp.top], [placed[q].comp.right, placed[q].comp.bottom]]); }

        var out = {
            status: "success",
            composition: { name: comp.name, width: comp.width, height: comp.height, centerX: comp.width / 2, centerY: comp.height / 2 },
            time: mcpRound(time),
            note: "comp values are in composition pixels: left/right/top/bottom of the visible box",
            layers: results,
            warnings: warnings
        };
        if (placed.length > 1) {
            out.leftToRight = gaps;
            out.together = mcpBox(all);
        }
        return JSON.stringify(out, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// Expression control types and their effect match names
var MCP_CONTROL_TYPES = {
    slider: { matchName: "ADBE Slider Control", label: "Slider Control" },
    angle: { matchName: "ADBE Angle Control", label: "Angle Control" },
    checkbox: { matchName: "ADBE Checkbox Control", label: "Checkbox Control" },
    color: { matchName: "ADBE Color Control", label: "Color Control" },
    point: { matchName: "ADBE Point Control", label: "Point Control" },
    point3d: { matchName: "ADBE Point3D Control", label: "3D Point Control" },
    layer: { matchName: "ADBE Layer Control", label: "Layer Control" },
    dropdown: { matchName: "ADBE Dropdown Control", label: "Dropdown Menu Control" }
};

// Quote a string for use inside an expression
function mcpQuote(s) {
    return "\"" + String(s).replace(/\\/g, "\\\\").replace(/"/g, "\\\"") + "\"";
}

// Convert a value given for a control type to what its property expects
function mcpControlValue(type, value, comp) {
    switch (type) {
        case "slider":
        case "angle":
            if (typeof value !== "number") { throw new Error(type + " value must be a number"); }
            return value;
        case "checkbox":
            return value ? 1 : 0;
        case "color":
            var c = mcpColor(value, "color value");
            return [c[0], c[1], c[2], 1];
        case "point":
            if (!value || value.length < 2) { throw new Error("point value must be [x, y]"); }
            return [value[0], value[1]];
        case "point3d":
            if (!value || value.length < 3) { throw new Error("point3d value must be [x, y, z]"); }
            return [value[0], value[1], value[2]];
        case "layer":
            if (typeof value === "number") { return mcpFindLayer(comp, { layerIndex: value }).index; }
            return mcpFindLayer(comp, { layerName: String(value) }).index;
        case "dropdown":
            if (typeof value !== "number" || value < 1) { throw new Error("dropdown value must be the 1-based item number"); }
            return Math.round(value);
    }
    throw new Error("Unknown control type: " + type);
}

// Evaluate a property's expression now and report whether After Effects accepted it
function mcpExpressionStatus(prop, comp) {
    try { prop.valueAtTime(comp.time, false); } catch (e) {}
    var err = "";
    try { err = prop.expressionError; } catch (e2) {}
    // expressionEnabled stays true after an error, although After Effects no longer evaluates the
    // expression, so report it as disabled when there is an error
    return { expressionEnabled: err ? false : prop.expressionEnabled, expressionError: err ? err : null };
}

function mcpPlainValue(v) {
    if (v instanceof Array) {
        var out = [];
        for (var i = 0; i < v.length; i++) { out.push(mcpRound(v[i])); }
        return out;
    }
    return (typeof v === "number") ? mcpRound(v) : v;
}

// --- addExpressionControl: add (or update) an expression control effect, optionally driving properties ---
// args: comp/layer target, type (slider|angle|checkbox|color|point|point3d|layer|dropdown), name, value,
//       items (dropdown menu entries), drive: [{ layerIndex|layerName (default: same layer), propertyName,
//       expression (optional; "{ctrl}" is replaced by the control reference) }]
// If an effect with that name already exists on the layer, its value is updated instead of adding a new one.
function addExpressionControl(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        var type = args.type || "slider";
        var spec = MCP_CONTROL_TYPES[type];
        if (!spec) { throw new Error("type must be slider, angle, checkbox, color, point, point3d, layer or dropdown"); }
        var effects = layer.property("ADBE Effect Parade");
        if (!effects) { throw new Error("Layer '" + layer.name + "' cannot have effects"); }
        var name = args.name || spec.label;
        var warnings = [];

        var effect = null;
        for (var i = 1; i <= effects.numProperties; i++) {
            if (effects.property(i).name === name) { effect = effects.property(i); break; }
        }
        var created = false;
        if (effect) {
            // A dropdown with custom items becomes a pseudo effect with its own match name
            var isDropdown = false;
            try { isDropdown = (type === "dropdown" && effect.property(1).isDropdownEffect === true); } catch (eDd) {}
            if (effect.matchName !== spec.matchName && !isDropdown) {
                throw new Error("Layer '" + layer.name + "' already has an effect named '" + name + "' that is not a " + type + " control");
            }
        } else {
            if (!effects.canAddProperty(spec.matchName)) { throw new Error("Cannot add a " + type + " control to layer '" + layer.name + "' (needs a newer After Effects?)"); }
            effect = effects.addProperty(spec.matchName);
            effect.name = name;
            created = true;
        }
        var effectIndex = effect.propertyIndex;
        var prop = effect.property(1);

        if (type === "dropdown" && args.items && args.items.length) {
            if (typeof prop.setPropertyParameters === "function") {
                prop.setPropertyParameters(args.items);
                // setPropertyParameters rebuilds the effect: old references are invalid and the
                // effect name is reset, so look it up again and restore the name
                effect = effects.property(effectIndex);
                if (effect.name !== name) { effect.name = name; }
                prop = effect.property(1);
            } else {
                warnings.push("This After Effects version cannot set dropdown items (needs AE 17.0.1+)");
            }
        }

        if (args.value !== undefined && args.value !== null) {
            var v = mcpControlValue(type, args.value, comp);
            if (prop.numKeys > 0) {
                prop.setValueAtTime(comp.time, v);
                warnings.push("The control has keyframes; the value was set as a keyframe at the current time (" + mcpRound(comp.time) + "s)");
            } else {
                prop.setValue(v);
            }
        }

        var ref = "effect(" + mcpQuote(name) + ")(1)";
        var driven = [];
        var drives = args.drive || [];
        for (var d = 0; d < drives.length; d++) {
            var item = drives[d];
            var hasTarget = (item.layerIndex !== undefined && item.layerIndex !== null) || item.layerName;
            var targetLayer = hasTarget ? mcpFindLayer(comp, item) : layer;
            var targetProp = mcpFindProperty(targetLayer, item.propertyName);
            if (!targetProp.canSetExpression) { throw new Error("Property '" + item.propertyName + "' on '" + targetLayer.name + "' does not take expressions"); }
            var fullRef = (targetLayer.index === layer.index) ? ref : "thisComp.layer(" + mcpQuote(layer.name) + ")." + ref;
            var expr = item.expression ? String(item.expression).split("{ctrl}").join(fullRef) : fullRef;
            targetProp.expression = expr;
            var st = mcpExpressionStatus(targetProp, comp);
            driven.push({ layer: targetLayer.name, property: item.propertyName, expression: expr, expressionEnabled: st.expressionEnabled, expressionError: st.expressionError });
        }

        var failed = 0;
        for (var f = 0; f < driven.length; f++) { if (driven[f].expressionError) { failed++; } }

        return JSON.stringify({
            status: failed ? "error" : "success",
            message: (created ? "Added " : "Updated ") + type + " control '" + effect.name + "' on layer '" + layer.name + "'" +
                (driven.length ? ", driving " + driven.length + " propert" + (driven.length === 1 ? "y" : "ies") + (failed ? " (" + failed + " expression error(s))" : "") : ""),
            created: created,
            control: { name: effect.name, type: type, index: effect.propertyIndex, value: mcpPlainValue(prop.value) },
            expressionReference: ref,
            fromOtherLayers: "thisComp.layer(" + mcpQuote(layer.name) + ")." + ref,
            driven: driven,
            warnings: warnings
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- setExpression: set or remove an expression on any property and report expression errors ---
// args: comp/layer target, propertyName (plain name or path such as "Effects/Glow/Glow Radius"),
//       expression ("" removes it)
function setExpression(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        var prop = mcpFindProperty(layer, args.propertyName);
        if (!prop.canSetExpression) { throw new Error("Property '" + args.propertyName + "' does not take expressions"); }
        var expr = (args.expression === undefined || args.expression === null) ? "" : String(args.expression);
        prop.expression = expr;
        if (expr === "") {
            return JSON.stringify({ status: "success", message: "Expression removed", layer: layer.name, property: args.propertyName, value: mcpPlainValue(prop.value) }, null, 2);
        }
        var st = mcpExpressionStatus(prop, comp);
        var value = null;
        try { value = mcpPlainValue(prop.valueAtTime(comp.time, false)); } catch (eV) {}
        return JSON.stringify({
            status: st.expressionError ? "error" : "success",
            message: st.expressionError ? "Expression set but After Effects reports an error (it is disabled until fixed)" : "Expression set",
            layer: layer.name,
            property: args.propertyName,
            expression: expr,
            expressionEnabled: st.expressionEnabled,
            expressionError: st.expressionError,
            valueAtCurrentTime: value
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- batchCommands: run several commands in one go, as one undo step ---
// args: commands: [{ command: "...", args: {...} }, ...], stopOnError (default true)
function batchCommands(args) {
    var results = [];
    var stopOnError = (args.stopOnError === false) ? false : true;
    var cmds = args.commands || [];
    var failed = 0;
    app.beginUndoGroup("MCP Batch");
    try {
        for (var i = 0; i < cmds.length; i++) {
            var c = cmds[i];
            var r;
            if (!c || !c.command) {
                r = JSON.stringify({ status: "error", message: "Missing 'command' in item " + (i + 1) });
            } else if (c.command === "batchCommands") {
                r = JSON.stringify({ status: "error", message: "Nested batches are not allowed" });
            } else {
                try {
                    r = dispatchCommand(c.command, c.args || {});
                    if (typeof r !== "string") { r = JSON.stringify(r); }
                } catch (e) {
                    r = JSON.stringify({ status: "error", message: e.toString() });
                }
            }
            var parsed;
            try { parsed = JSON.parse(r); } catch (pe) { parsed = { raw: r }; }
            var isErr = mcpIsError(r);
            if (isErr) { failed++; }
            results.push({ step: i + 1, command: c ? c.command : null, ok: !isErr, result: parsed });
            if (isErr && stopOnError) { break; }
        }
    } finally {
        app.endUndoGroup();
    }
    return JSON.stringify({
        status: failed === 0 ? "success" : "error",
        message: "Ran " + results.length + " of " + cmds.length + " command(s), " + failed + " failed",
        results: results
    }, null, 2);
}

// --- runExtendScript: run ExtendScript code safely ---
// args: code (function body; use return to send a value back), undoName, suppressDialogs (default true)
// The code runs as the body of a new function, so its variables stay local and it cannot touch the
// panel. Errors come back as JSON with the line number in the code (After Effects never shows its
// "Unable to execute script" dialog, which would block it until someone clicks OK). alert/confirm/
// prompt are replaced so they cannot open dialogs; log(...) collects messages. Everything the code
// changes is one Undo step.
function mcpSerialize(v, depth) {
    if (v === null || v === undefined) { return null; }
    var t = typeof v;
    if (t === "number") { return isFinite(v) ? v : String(v); }
    if (t === "string" || t === "boolean") { return v; }
    if (t === "function") { return "[function]"; }
    if (depth > 4) { return String(v); }
    if (v instanceof Array) {
        var a = [];
        for (var i = 0; i < v.length && i < 1000; i++) { a.push(mcpSerialize(v[i], depth + 1)); }
        return a;
    }
    var tag = "";
    try { tag = Object.prototype.toString.call(v); } catch (eT) {}
    if (tag === "[object Object]" && v.constructor === Object) {
        var o = {};
        for (var k in v) {
            try { if (v.hasOwnProperty(k)) { o[k] = mcpSerialize(v[k], depth + 1); } } catch (eK) {}
        }
        return o;
    }
    // After Effects objects (CompItem, Layer, Property...): describe them instead of walking them
    var typeMatch = String(v).match(/^\[object (\w+)\]/);
    var d = { type: typeMatch ? typeMatch[1] : String(v) };
    try { if (v.name !== undefined) { d.name = String(v.name); } } catch (e1) {}
    try { if (v.id !== undefined) { d.id = v.id; } } catch (e2) {}
    try { if (v.index !== undefined) { d.index = v.index; } } catch (e3) {}
    try { if (v.matchName !== undefined) { d.matchName = String(v.matchName); } } catch (e4) {}
    return d;
}

// Turn any value into text without the ExtendScript traps that open a dialog or stop the script even inside
// try/catch: "text" + errorObject ("Object of type Error found where a Number... is needed") and
// "text" + arrayValue such as prop.keyValue(1) ("invalid numeric result (divide by zero?)").
// lineOffset: added to an Error's line number (run-extendscript code is one line lower inside new Function).
function mcpSafeStr(v, lineOffset) {
    try {
        if (v === null) { return "null"; }
        if (v === undefined) { return "undefined"; }
        var t = typeof v;
        if (t === "string") { return v; }
        if (t === "number") { return isFinite(v) ? String(v) : (isNaN(v) ? "NaN" : (v > 0 ? "Infinity" : "-Infinity")); }
        if (t === "boolean") { return v ? "true" : "false"; }
        var isErr = false;
        try { isErr = v instanceof Error; } catch (eI) {}
        if (isErr) {
            var name = "Error", msg = "", line = "";
            try { name = String(v.name); } catch (eN) {}
            try { msg = String(v.message); } catch (eM) {}
            try { if (typeof v.line === "number") { line = " (line " + (v.line + (lineOffset || 0)) + ")"; } } catch (eL) {}
            return name + ": " + msg + line;
        }
        return JSON.stringify(mcpSerialize(v, 0));
    } catch (e) {
        return "[value that cannot be shown as text]";
    }
}

function runExtendScript(args) {
    var code = args.code;
    if (typeof code !== "string" || !code.replace(/\s/g, "")) {
        return JSON.stringify({ status: "error", message: "code is required." });
    }
    var logs = [];
    function addLog(kind, parts) {
        var texts = [];
        for (var i = 0; i < parts.length; i++) {
            var p = parts[i];
            texts.push(mcpSafeStr(p, -1));
        }
        if (logs.length < 500) { logs.push((kind ? kind + ": " : "") + texts.join(" ")); }
    }
    var api = {
        log: function () { addLog("", arguments); },
        alert: function () { addLog("alert", arguments); },
        confirm: function () { addLog("confirm (answered false)", arguments); return false; },
        prompt: function () { addLog("prompt (answered null)", arguments); return null; }
    };
    var suppress = args.suppressDialogs !== false;
    var undoName = args.undoName || "MCP script";
    var started = new Date().getTime();
    var fn;
    try {
        fn = new Function("log", "alert", "confirm", "prompt", "str", code);
    } catch (eSyntax) {
        return JSON.stringify({
            status: "error", phase: "syntax", message: eSyntax.toString(),
            line: eSyntax.line ? eSyntax.line - 1 : undefined,
            note: "Nothing was run."
        });
    }
    var value, failure = null;
    if (suppress) { try { app.beginSuppressDialogs(); } catch (eS) {} }
    app.beginUndoGroup(undoName);
    try {
        value = fn(api.log, api.alert, api.confirm, api.prompt, function (v) { return mcpSafeStr(v, -1); });
    } catch (eRun) {
        failure = eRun;
    } finally {
        app.endUndoGroup();
        if (suppress) { try { app.endSuppressDialogs(false); } catch (eS2) {} }
    }
    var out = { seconds: Math.round((new Date().getTime() - started) / 10) / 100 };
    if (failure) {
        out.status = "error";
        out.phase = "run";
        out.message = mcpSafeStr(failure, -1);
        try { if (failure.line) { out.line = failure.line - 1; } } catch (eLine) {}
        out.note = "Changes made before the error are kept as one Undo step ('" + undoName + "'): use Edit > Undo to remove them.";
    } else {
        out.status = "success";
        out.result = mcpSerialize(value, 0);
    }
    if (logs.length) { out.logs = logs; }
    return JSON.stringify(out, null, 2);
}

// ===================== Region tracking (track-region) =====================

// Step 1: what the server needs to track a region of a footage layer: the file, the region at the
// reference time (from args.region or a mask, in layer = footage pixels) and, for every comp frame in the
// range, the footage frame number shown (stretch, time remapping and frame rate are taken into account).
function trackPrepare(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        var src = layer.source;
        if (!src || !(src instanceof FootageItem) || !src.file) {
            throw new Error("Layer '" + layer.name + "' is not a video file layer (track-region needs footage from a movie file).");
        }
        if (src.mainSource.isStill) { throw new Error("Layer '" + layer.name + "' is a still image; there is nothing to track."); }
        var fps = src.frameRate;
        var fd = comp.frameDuration;
        var refTime = (args.referenceTime !== undefined && args.referenceTime !== null) ? args.referenceTime : comp.time;
        var start = (args.startTime !== undefined && args.startTime !== null) ? args.startTime : Math.max(0, layer.inPoint);
        var end = (args.endTime !== undefined && args.endTime !== null) ? args.endTime : Math.min(comp.duration, layer.outPoint);
        start = Math.max(start, layer.inPoint, 0);
        end = Math.min(end, layer.outPoint, comp.duration);
        if (end - start < fd / 2) { throw new Error("The time range is empty (the layer is visible " + mcpRound(layer.inPoint) + "–" + mcpRound(layer.outPoint) + " s)."); }
        if (refTime < start || refTime > end) { throw new Error("referenceTime " + mcpRound(refTime) + " s is outside the tracked range " + mcpRound(start) + "–" + mcpRound(end) + " s."); }

        var region = null, maskUsed = null, warnings = [];
        if (args.region) {
            region = { x: args.region.x, y: args.region.y, width: args.region.width, height: args.region.height };
        } else {
            var group = layer.property("ADBE Mask Parade");
            if (!group || group.numProperties === 0) {
                throw new Error("Draw a mask around the area to track on layer '" + layer.name + "' (or give region {x, y, width, height} in layer pixels).");
            }
            var m = null;
            for (var i = 1; i <= group.numProperties; i++) {
                if (!args.maskName || group.property(i).name === args.maskName) { m = group.property(i); break; }
            }
            if (!m) { throw new Error("No mask named '" + args.maskName + "' on layer '" + layer.name + "'"); }
            var shape = m.property("ADBE Mask Shape").valueAtTime(refTime, false);
            var b = mcpBox(shape.vertices);
            if (!b || b.width < 4 || b.height < 4) { throw new Error("Mask '" + m.name + "' is too small to track."); }
            region = { x: b.left, y: b.top, width: b.width, height: b.height };
            maskUsed = { index: m.propertyIndex, name: m.name };
        }
        if (region.width < 4 || region.height < 4) { throw new Error("The region is too small to track."); }

        // footage frame shown at each comp frame
        var frames = [], refIndex = -1, t;
        var first = Math.ceil((start - 1e-6) / fd);
        var last = Math.floor((end - 1e-6) / fd);
        for (var f = first; f <= last; f++) {
            t = f * fd;
            var st = layer.timeRemapEnabled ? layer.timeRemap.valueAtTime(t, false) : (t - layer.startTime) * 100 / layer.stretch;
            var n = Math.floor(st * fps + 1e-3);
            if (n < 0) { n = 0; }
            frames.push([mcpRound(t), n]);
            if (refIndex < 0 && t >= refTime - fd / 2) { refIndex = frames.length - 1; }
        }
        if (refIndex < 0) { refIndex = frames.length - 1; }
        // centre of a layer the user drew on the jar's front, in the tracked layer's pixels
        var centerOn = null;
        if (args.centerLayer) {
            var cl = null;
            for (var ci = 1; ci <= comp.numLayers; ci++) { if (comp.layer(ci).name === args.centerLayer) { cl = comp.layer(ci); break; } }
            if (!cl) { throw new Error("No layer named '" + args.centerLayer + "' in '" + comp.name + "' (centerLayer)."); }
            var cp;
            if (cl.nullLayer) { cp = cl.property("ADBE Transform Group").property("ADBE Anchor Point").valueAtTime(refTime, false); }
            else { var cr = cl.sourceRectAtTime(refTime, false); cp = [cr.left + cr.width / 2, cr.top + cr.height / 2]; }
            app.beginUndoGroup("MCP track region: centre");
            try {
                var cc = mcpToComp(cl, [[cp[0], cp[1]]], refTime), cm = mcpCompToLayerMap(layer, refTime);
                if (!cc || !cm) { throw new Error("The position of '" + cl.name + "' on '" + layer.name + "' could not be read; is one of them locked?"); }
                var cq = cm.point(cc[0]);
                centerOn = { x: mcpRound(cq[0]), y: mcpRound(cq[1]) };
            } finally { app.endUndoGroup(); }
            if (!cl.guideLayer && cl.enabled) { warnings.push("Layer '" + cl.name + "' is still visible: hide it or make it a guide layer before rendering."); }
        }
        if (layer.threeDLayer) { warnings.push("The layer is 3D; the track is in the layer's own plane."); }
        if (Math.abs(src.pixelAspect - 1) > 0.001) { warnings.push("The footage has non-square pixels (" + src.pixelAspect + "); the track is in footage pixels."); }
        return JSON.stringify({
            status: "success",
            composition: comp.name,
            layer: { index: layer.index, name: layer.name },
            file: src.file.fsName,
            width: src.width, height: src.height, fps: fps,
            frameDuration: fd,
            region: region,
            mask: maskUsed,
            referenceTime: mcpRound(frames[refIndex][0]),
            referenceIndex: refIndex,
            frames: frames,
            centerOn: centerOn || undefined,
            projectSaved: !!app.project.file,
            projectFolder: app.project.file ? app.project.file.parent.fsName : undefined,
            warnings: warnings
        });
    } catch (error) {
        return JSON.stringify({ status: "error", message: mcpSafeStr(error) });
    }
}

// Parent without After Effects' compensation: plain `child.parent = p` changes the child's rotation and
// scale so it does not jump, which would add the parent's inverse transform on top of the track.
function mcpParentNoJump(child, parent) {
    if (typeof child.setParentWithJump === "function") { child.setParentWithJump(parent); return; }
    child.parent = parent;
    var tr = child.property("ADBE Transform Group");
    try { tr.property("ADBE Rotate Z").setValue(0); } catch (e1) {}
    try { tr.property("ADBE Scale").setValue([100, 100, 100]); } catch (e2) {}
}

// Frame n of a generated file belongs to key n; hold the first and the last frame outside the tracked range
function mcpHoldFrames(layer, times, frameRate) {
    layer.timeRemapEnabled = true;
    var rm = layer.property("ADBE Time Remapping"), last = times[times.length - 1];
    rm.setValueAtTime(times[0], 0);
    if (times.length > 1) { rm.setValueAtTime(last, (times.length - 1) / frameRate); }
    for (var k = rm.numKeys; k >= 1; k--) {
        var t = rm.keyTime(k);
        if (Math.abs(t - times[0]) > 0.0005 && Math.abs(t - last) > 0.0005) { rm.removeKey(k); }
    }
}

// Bezier Warp cuts its edge at whole pixels. The label is warped a little further out; this solid with the exact
// outline as a mask (and the label's own blur) is its track matte.
function mcpWarpEdge(comp, layer, overlay, times, wrap) {
    var m = comp.layers.addSolid([1, 1, 1], overlay.source.name.replace(/ Düz$/, "") + " Kenar (matte)", layer.source.width, layer.source.height, 1, comp.duration);
    m.moveBefore(overlay);
    m.startTime = 0; m.inPoint = overlay.inPoint; m.outPoint = overlay.outPoint;
    mcpParentNoJump(m, layer);
    var t = m.property("ADBE Transform Group");
    t.property("ADBE Anchor Point").setValue([0, 0]);
    t.property("ADBE Position").setValue([0, 0]);
    t.property("ADBE Rotate Z").setValue(0);
    t.property("ADBE Scale").setValue([100, 100]);
    var shapes = [];
    for (var f = 0; f < wrap.edge.length; f++) {
        var k = wrap.edge[f], s = new Shape();
        var d = function (a, o) { return [k[a][0] - k[o][0], k[a][1] - k[o][1]]; };
        s.vertices = [k[0], k[3], k[6], k[9]];
        s.outTangents = [d(1, 0), d(4, 3), d(7, 6), d(10, 9)];
        s.inTangents = [d(11, 0), d(2, 3), d(5, 6), d(8, 9)];
        s.closed = true;
        shapes.push(s);
    }
    m.property("ADBE Mask Parade").addProperty("ADBE Mask Atom").property("ADBE Mask Shape").setValuesAtTimes(times, shapes);
    if (wrap.blur) {
        var b = m.property("ADBE Effect Parade").addProperty("ADBE Gaussian Blur 2");
        b.property(1).setValuesAtTimes(times, wrap.blur);
        try { b.property(3).setValue(0); } catch (e) {}
        // the label's own blurred edge must not show inside the matte: make it solid again
        overlay.property("ADBE Effect Parade").addProperty("ADBE Pro Levels2").property("ADBE Pro Levels2-0033").setValue(0.03);
    }
    if (typeof overlay.setTrackMatte === "function") { overlay.setTrackMatte(m, TrackMatteType.ALPHA); }
    else { overlay.trackMatteType = TrackMatteType.ALPHA; }
    m.enabled = false;
    return m;
}

// Horizontal blur at both ends of the flat label, stronger toward the ends (see `rim` in the server)
function mcpSoftRim(flat, rim) {
    var w = flat.width, h = flat.height;
    for (var i = rim.length - 1; i >= 0; i--) {
        var a = flat.layers.addSolid([1, 1, 1], "Kenar yumuşatma " + (i + 1), w, h, 1, flat.duration);
        a.adjustmentLayer = true;
        for (var side = 0; side < 2; side++) {
            var x0 = side ? w - rim[i].to : -200, x1 = side ? w + 200 : rim[i].to, s = new Shape();
            s.vertices = [[x0, -200], [x1, -200], [x1, h + 200], [x0, h + 200]];
            s.closed = true;
            var m = a.property("ADBE Mask Parade").addProperty("ADBE Mask Atom");
            m.property("ADBE Mask Shape").setValue(s);
            m.property("ADBE Mask Feather").setValue([rim[i].feather, 0]);
        }
        var b = a.property("ADBE Effect Parade").addProperty("ADBE Gaussian Blur 2");
        b.property(1).setValue(rim[i].blur);
        b.property(2).setValue(2); // horizontal
        b.property(3).setValue(1); // repeat edge pixels
    }
}

// A piece of the video with transparency (made by the server), laid exactly over the video layer
function mcpAddCutout(comp, layer, nul, times, cut, name) {
    var item = app.project.importFile(new ImportOptions(new File(cut.path)));
    item.mainSource.conformFrameRate = comp.frameRate;
    try { item.mainSource.alphaMode = AlphaMode.STRAIGHT; } catch (ea) {}
    var l = comp.layers.add(item), t = l.property("ADBE Transform Group");
    l.name = name;
    l.startTime = 0;
    mcpHoldFrames(l, times, comp.frameRate);
    l.inPoint = nul.inPoint;
    l.outPoint = nul.outPoint;
    mcpParentNoJump(l, layer);
    t.property("ADBE Anchor Point").setValue([0, 0]);
    t.property("ADBE Position").setValue([cut.x, cut.y]);
    t.property("ADBE Rotate Z").setValue(0);
    t.property("ADBE Scale").setValue(cut.scale);
    l.label = layer.label;
    return l;
}

// Step 2: build the result. A null parented to the tracked layer gets Position / Scale / Rotation keys
// (layer pixels; its origin is the centre of the region). An optional image is parented to the null and
// fitted to the region. Frames where the match was weak are marked on the null.
function trackApply(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        var times = args.times, pos = args.positions, scl = args.scales, rot = args.rotations;
        if (!times || !times.length) { throw new Error("No track samples."); }
        var name = args.name || (layer.name + " Takip");
        app.beginUndoGroup("MCP track region");
        var created = [], look = null, notes = [];
        try {
            var nul = comp.layers.addNull(comp.duration);
            nul.name = name;
            nul.moveBefore(layer);
            nul.startTime = 0;
            nul.inPoint = Math.max(0, layer.inPoint);
            nul.outPoint = Math.min(comp.duration, layer.outPoint);
            mcpParentNoJump(nul, layer);
            var tr = nul.property("ADBE Transform Group");
            tr.property("ADBE Anchor Point").setValue([0, 0, 0]);
            var pP = tr.property("ADBE Position"), pS = tr.property("ADBE Scale"), pR = tr.property("ADBE Rotate Z");
            var sv = [];
            for (var i = 0; i < scl.length; i++) { sv.push([scl[i], scl[i], 100]); }
            pP.setValuesAtTimes(times, pos);
            if (args.trackScale !== false) { pS.setValuesAtTimes(times, sv); } else { pS.setValue([scl[0], scl[0], 100]); }
            if (args.trackRotation !== false) { pR.setValuesAtTimes(times, rot); } else { pR.setValue(rot[0]); }
            nul.label = 9;
            // perspective: the four corners (layer pixels of the tracked layer) as Point Controls
            if (args.corners) {
                var cnames = ["Sol Üst", "Sağ Üst", "Sağ Alt", "Sol Alt"];
                var fxs = nul.property("ADBE Effect Parade");
                for (var cc = 0; cc < 4; cc++) {
                    var pc = fxs.addProperty("ADBE Point Control");
                    pc.name = cnames[cc];
                    var cv = [];
                    for (var fi = 0; fi < args.corners.length; fi++) { cv.push(args.corners[fi][cc]); }
                    pc.property(1).setValuesAtTimes(times, cv);
                }
            }
            // cylinder: how far it has turned since the reference time
            if (args.turns) {
                var ac = nul.property("ADBE Effect Parade").addProperty("ADBE Slider Control");
                ac.name = "Dönüş (derece)";
                ac.property(1).setValuesAtTimes(times, args.turns);
            }
            created.push({ index: nul.index, name: nul.name, role: "track null" });

            // weak-match ranges as layer markers
            var lost = args.lostRanges || [];
            for (var k = 0; k < lost.length; k++) {
                var mv = new MarkerValue("Takip zayıf: ara değer");
                mv.duration = Math.max(0, lost[k][1] - lost[k][0]);
                nul.property("ADBE Marker").setValueAtTime(lost[k][0], mv);
            }

            var overlay = null, edgeLayer = null;
            if (args.imagePath) {
                var f = new File(args.imagePath);
                if (!f.exists) { throw new Error("Image not found: " + args.imagePath); }
                var item = app.project.importFile(new ImportOptions(f));
                var flat = null;
                if (args.wrap) {
                    // cylinder: the flat image in its own comp; turning the cylinder slides it sideways there
                    var wr = args.wrap, base = item.name.replace(/\.[^.]+$/, "");
                    flat = app.project.items.addComp(base + " Düz", wr.width, wr.height, 1, comp.duration, comp.frameRate);
                    var fl = flat.layers.add(item);
                    var ft = fl.property("ADBE Transform Group");
                    ft.property("ADBE Scale").setValue(wr.scale);
                    var fp = [];
                    for (var oi = 0; oi < wr.offsets.length; oi++) { fp.push([wr.width / 2 + wr.offsets[oi], wr.height / 2]); }
                    ft.property("ADBE Position").setValuesAtTimes(times, fp);
                    if (wr.extend) {
                        var tile = fl.property("ADBE Effect Parade").addProperty("ADBE Tile");
                        tile.property(4).setValue(wr.extend);
                        tile.property(6).setValue(1);
                    }
                    // the old label's light: white paper as Multiply, the level of its black print as Screen
                    if (wr.light) {
                        look = look || {};
                        var lf = app.project.importFile(new ImportOptions(new File(wr.light.path)));
                        lf.mainSource.conformFrameRate = comp.frameRate;
                        var ll = flat.layers.add(lf);
                        ll.name = "Işık (Multiply)";
                        ll.property("ADBE Transform Group").property("ADBE Scale").setValue([wr.width / lf.width * 100, wr.height / lf.height * 100]);
                        ll.blendingMode = BlendingMode.MULTIPLY;
                        ll.preserveTransparency = true;
                        mcpHoldFrames(ll, times, comp.frameRate);
                        ll.inPoint = 0; ll.outPoint = flat.duration;
                        look.light = ll.name;
                        if (wr.light.sheen) {
                            // reflections over the old label, brighter in some places than in others
                            var sf = app.project.importFile(new ImportOptions(new File(wr.light.sheen)));
                            sf.mainSource.conformFrameRate = comp.frameRate;
                            var sl = flat.layers.add(sf);
                            sl.name = "Yansıma (Screen)";
                            sl.property("ADBE Transform Group").property("ADBE Scale").setValue([wr.width / sf.width * 100, wr.height / sf.height * 100]);
                            sl.blendingMode = BlendingMode.SCREEN;
                            sl.preserveTransparency = true;
                            mcpHoldFrames(sl, times, comp.frameRate);
                            sl.inPoint = 0; sl.outPoint = flat.duration;
                            look.reflection = sl.name;
                        } else if (wr.light.black) {
                            var bs = flat.layers.addSolid(wr.light.black, "Siyah seviyesi (Screen)", wr.width, wr.height, 1, flat.duration);
                            bs.blendingMode = BlendingMode.SCREEN;
                            bs.preserveTransparency = true;
                            look.black = bs.name;
                        }
                        if (app.project.linearBlending) { notes.push("The project blends colors in linear light (Project Settings); the light layers were measured for normal blending and will look too bright or too dark."); }
                    }
                    if (wr.rim) { mcpSoftRim(flat, wr.rim); }
                }
                overlay = comp.layers.add(flat || item);
                overlay.moveBefore(nul);
                overlay.startTime = 0;
                overlay.inPoint = nul.inPoint;
                overlay.outPoint = nul.outPoint;
                var ot = overlay.property("ADBE Transform Group");
                if (args.wrap) {
                    mcpParentNoJump(overlay, layer);
                    ot.property("ADBE Anchor Point").setValue([0, 0]);
                    ot.property("ADBE Position").setValue([0, 0]);
                    ot.property("ADBE Rotate Z").setValue(0);
                    ot.property("ADBE Scale").setValue([100, 100]);
                    var bw = overlay.property("ADBE Effect Parade").addProperty("ADBE BEZMESH");
                    for (var bi = 0; bi < 12; bi++) {
                        var bv = [];
                        for (var bf = 0; bf < args.wrap.points.length; bf++) { bv.push(args.wrap.points[bf][bi]); }
                        bw.property(bi + 1).setValuesAtTimes(times, bv);
                    }
                    bw.property(13).setValue(10);
                    if (args.wrap.blur) {
                        look = look || {};
                        var gb = overlay.property("ADBE Effect Parade").addProperty("ADBE Gaussian Blur 2");
                        gb.property(1).setValuesAtTimes(times, args.wrap.blur);
                        try { gb.property(3).setValue(0); } catch (eg) {}
                        look.blur = gb.name;
                    }
                    if (args.wrap.edge) { edgeLayer = mcpWarpEdge(comp, layer, overlay, times, args.wrap); }
                } else if (args.imageCorners) {
                    // Corner Pin: the image sits in the tracked layer's own space (identity transform under it)
                    mcpParentNoJump(overlay, layer);
                    ot.property("ADBE Anchor Point").setValue([0, 0]);
                    ot.property("ADBE Position").setValue([0, 0]);
                    ot.property("ADBE Rotate Z").setValue(0);
                    ot.property("ADBE Scale").setValue([100, 100]);
                    var pin = overlay.property("ADBE Effect Parade").addProperty("ADBE Corner Pin");
                    // Corner Pin order: upper left, upper right, lower left, lower right
                    var order = [0, 1, 3, 2];
                    for (var pi = 0; pi < 4; pi++) {
                        var pv = [];
                        for (var fj = 0; fj < args.imageCorners.length; fj++) { pv.push(args.imageCorners[fj][order[pi]]); }
                        pin.property(pi + 1).setValuesAtTimes(times, pv);
                    }
                } else {
                    mcpParentNoJump(overlay, nul);
                    ot.property("ADBE Anchor Point").setValue([item.width / 2, item.height / 2]);
                    ot.property("ADBE Position").setValue([0, 0]);
                    ot.property("ADBE Rotate Z").setValue(0);
                    var rw = args.regionWidth, rh = args.regionHeight;
                    var sx = rw / item.width * 100, sy = rh / item.height * 100;
                    if (args.fit === "width") { sy = sx; }
                    else if (args.fit === "height") { sx = sy; }
                    ot.property("ADBE Scale").setValue([sx, sy]);
                }
                if (args.opacity !== undefined && args.opacity !== null) { ot.property("ADBE Opacity").setValue(args.opacity); }
                overlay.name = args.overlayName || (item.name.replace(/\.[^.]+$/, "") + " (takip)");
                created.unshift({ index: overlay.index, name: overlay.name, role: "overlay", item: item.id, flatComp: flat ? flat.name : undefined });
                created[1].index = nul.index;
                if (edgeLayer) { created.unshift({ index: edgeLayer.index, name: edgeLayer.name, role: "edge matte" }); }
            }

            // the old label's rim painted over: right above the video
            if (args.plate) {
                var pl = mcpAddCutout(comp, layer, nul, times, args.plate, layer.name.replace(/\.[^.]+$/, "") + " Temiz zemin");
                pl.moveBefore(layer);
                created.push({ index: pl.index, name: pl.name, role: "clean plate", item: pl.source.id });
            }

            // what stands in front of the area: a cut-out of the video itself, above the image
            if (args.front) {
                var fg = mcpAddCutout(comp, layer, nul, times, args.front, layer.name.replace(/\.[^.]+$/, "") + " Ön Plan");
                fg.moveBefore(edgeLayer || overlay || nul);
                for (var ci = 0; ci < created.length; ci++) { created[ci].index++; }
                created.unshift({ index: fg.index, name: fg.name, role: "foreground", item: fg.source.id });
                var vfx = layer.property("ADBE Effect Parade"), on = 0;
                for (var vi = 1; vfx && vi <= vfx.numProperties; vi++) { if (vfx.property(vi).enabled) { on++; } }
                if (on) { notes.push("Layer '" + layer.name + "' has effects; the foreground layer comes from the original file, so copy color effects to '" + fg.name + "' too."); }
            }

            if (args.maskIndex && args.disableMask !== false) {
                var mk = layer.property("ADBE Mask Parade").property(args.maskIndex);
                if (mk && mk.maskMode !== MaskMode.NONE) { mk.maskMode = MaskMode.NONE; }
            }
        } finally {
            app.endUndoGroup();
        }
        return JSON.stringify({ status: "success", composition: comp.name, trackedLayer: { index: layer.index, name: layer.name }, created: created, look: look || undefined, warnings: notes });
    } catch (error) {
        return JSON.stringify({ status: "error", message: mcpSafeStr(error) });
    }
}

// ===================== Project items: import, replace, add, duplicate, masks =====================

// Find one project item by id or name (optionally of one type). prefix lets a command take two items
// (e.g. sourceItemId / sourceName). Throws a clear error when missing or ambiguous.
function mcpFindItem(args, idKey, nameKey, type, label) {
    var proj = app.project, i, it;
    var id = args[idKey], name = args[nameKey];
    if (id !== undefined && id !== null) {
        for (i = 1; i <= proj.numItems; i++) {
            it = proj.item(i);
            if (it.id === id) {
                if (type && mcpItemType(it) !== type && !(type === "footage" && mcpItemType(it) === "solid")) {
                    throw new Error(label + " id " + id + " is a " + mcpItemType(it) + ", not a " + type);
                }
                return it;
            }
        }
        throw new Error("No project item with id " + id);
    }
    if (!name) { throw new Error("Give " + idKey + " or " + nameKey + " for the " + label); }
    var found = [];
    for (i = 1; i <= proj.numItems; i++) {
        it = proj.item(i);
        if (it.name === name && mcpItemType(it) !== "folder" && (!type || mcpItemType(it) === type)) { found.push(it); }
    }
    if (!found.length) { throw new Error("No " + (type || "project item") + " named '" + name + "'"); }
    if (found.length > 1) {
        var list = [];
        for (i = 0; i < found.length; i++) { list.push(mcpItemType(found[i]) + " id " + found[i].id + " (" + mcpItemPath(found[i]) + ")"); }
        throw new Error(found.length + " items are named '" + name + "': " + list.join(", ") + ". Use " + idKey + " to pick one");
    }
    return found[0];
}

// AVItem is not defined as a class in every After Effects version: comps and footage are the AV items
function mcpIsAVItem(item) { return (item instanceof CompItem) || (item instanceof FootageItem); }

// Short description of a project item for replies
function mcpItemInfo(item) {
    var info = { id: item.id, name: item.name, type: mcpItemType(item), path: mcpItemPath(item) };
    try {
        if (mcpIsAVItem(item)) {
            info.width = item.width; info.height = item.height;
            info.duration = mcpRound(item.duration);
            if (item.frameRate) { info.frameRate = mcpRound(item.frameRate); }
            info.hasVideo = item.hasVideo; info.hasAudio = item.hasAudio;
        }
        if (item instanceof FootageItem) {
            if (item.file) { info.file = item.file.fsName; }
            if (item.mainSource && item.mainSource.isStill !== undefined) { info.isStill = item.mainSource.isStill; }
            if (item.footageMissing) { info.missing = true; }
        }
        if (item instanceof CompItem) { info.numLayers = item.numLayers; }
        info.usedInComps = item.usedIn ? item.usedIn.length : 0;
    } catch (e) {}
    return info;
}

function mcpFindOrCreateFolder(name) {
    var proj = app.project;
    for (var i = 1; i <= proj.numItems; i++) {
        var it = proj.item(i);
        if (it instanceof FolderItem && it.name === name) { return it; }
    }
    return proj.items.addFolder(name);
}

// --- importFootage: import files into the project ---
// args: files (paths), sequence (import each file as the first frame of an image sequence), frameRate,
//       importAs (footage | comp | compCroppedLayers, for layered PSD/AI files), folder (project folder
//       name, created if missing), allowDuplicates (default false: a file already in the project is reused)
function importFootage(args) {
    var undoOpen = false;
    try {
        var files = args.files || (args.file ? [args.file] : []);
        if (!files.length) { throw new Error("Give files (paths) to import"); }
        var asTypes = { footage: ImportAsType.FOOTAGE, comp: ImportAsType.COMP, compCroppedLayers: ImportAsType.COMP_CROPPED_LAYERS };
        var importAs = args.importAs || "footage";
        if (!asTypes[importAs]) { throw new Error("importAs must be footage, comp or compCroppedLayers"); }
        var missing = [], i, j;
        for (i = 0; i < files.length; i++) { if (!new File(files[i]).exists) { missing.push(files[i]); } }
        if (missing.length) { throw new Error("File not found (nothing was imported): " + missing.join(", ")); }

        var proj = app.project;
        app.beginUndoGroup("MCP Import Footage");
        undoOpen = true;
        var folder = args.folder ? mcpFindOrCreateFolder(args.folder) : null;
        var results = [];
        for (i = 0; i < files.length; i++) {
            var f = new File(files[i]);
            var existing = null;
            if (!args.allowDuplicates && importAs === "footage") {
                for (j = 1; j <= proj.numItems; j++) {
                    var it = proj.item(j);
                    if (it instanceof FootageItem && it.file && it.file.fsName === f.fsName) { existing = it; break; }
                }
            }
            if (existing) {
                var infoE = mcpItemInfo(existing);
                infoE.note = "Already in the project; reused (allowDuplicates: true imports it again)";
                results.push(infoE);
                continue;
            }
            var opts = new ImportOptions(f);
            if (importAs !== "footage") {
                if (!opts.canImportAs(asTypes[importAs])) { throw new Error(f.name + " cannot be imported as " + importAs + " (only layered files such as PSD or AI can)"); }
                opts.importAs = asTypes[importAs];
            }
            if (args.sequence) { opts.sequence = true; }
            var item = proj.importFile(opts);
            if (folder) { item.parentFolder = folder; }
            // Image sequences come in at the frame rate set in AE's preferences; conform them if asked
            if (args.frameRate && item instanceof FootageItem && item.mainSource && !item.mainSource.isStill) {
                try { item.mainSource.conformFrameRate = args.frameRate; } catch (eFr) {}
            }
            results.push(mcpItemInfo(item));
        }
        var reused = 0;
        for (i = 0; i < results.length; i++) { if (results[i].note) { reused++; } }
        return JSON.stringify({ status: "success", message: "Imported " + (results.length - reused) + " file(s)" + (reused ? ", reused " + reused + " already in the project" : ""), items: results }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// --- replaceFootage: point a footage item to another file (every layer using it follows) ---
// args: itemId | itemName, file, sequence (the new file is the first frame of an image sequence)
function replaceFootage(args) {
    var undoOpen = false;
    try {
        var item = mcpFindItem(args, "itemId", "itemName", "footage", "footage item");
        if (!(item instanceof FootageItem) || item.mainSource instanceof SolidSource) { throw new Error("'" + item.name + "' is not a file footage item"); }
        if (!args.file) { throw new Error("file is required"); }
        var f = new File(args.file);
        if (!f.exists) { throw new Error("File not found: " + args.file); }
        var before = mcpItemInfo(item);
        app.beginUndoGroup("MCP Replace Footage");
        undoOpen = true;
        if (args.sequence) { item.replaceWithSequence(f, false); } else { item.replace(f); }
        var after = mcpItemInfo(item);
        var warnings = [];
        if (before.width !== after.width || before.height !== after.height) { warnings.push("Size changed from " + before.width + "x" + before.height + " to " + after.width + "x" + after.height + "; layers keep their scale, so check the framing."); }
        if (before.duration !== after.duration && !after.isStill) { warnings.push("Duration changed from " + before.duration + "s to " + after.duration + "s; check the layers' out points."); }
        return JSON.stringify({ status: "success", message: "Footage replaced; " + after.usedInComps + " comp(s) use it", before: before, after: after, warnings: warnings }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// --- replaceLayerSource: swap the source of one layer for another project item (Alt-drag in AE) ---
// args: comp/layer target, sourceItemId | sourceName, fixExpressions (default true)
function replaceLayerSource(args) {
    var undoOpen = false;
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        if (!(layer instanceof AVLayer) || !layer.source || layer instanceof TextLayer || layer instanceof ShapeLayer) {
            throw new Error("Layer '" + layer.name + "' has no source to replace (text, shape, camera and light layers have none)");
        }
        var item = mcpFindItem(args, "sourceItemId", "sourceName", null, "new source");
        if (!(mcpIsAVItem(item))) { throw new Error("'" + item.name + "' cannot be a layer source"); }
        if (item === comp) { throw new Error("A comp cannot contain itself"); }
        var oldSource = layer.source;
        var keptName = layer.name;
        var nameWasSource = (layer.name === oldSource.name);
        app.beginUndoGroup("MCP Replace Layer Source");
        undoOpen = true;
        layer.replaceSource(item, args.fixExpressions !== false);
        return JSON.stringify({
            status: "success",
            message: "Layer source replaced",
            composition: comp.name,
            layer: { index: layer.index, name: layer.name, previousName: keptName },
            oldSource: mcpItemInfo(oldSource),
            newSource: mcpItemInfo(item),
            note: nameWasSource ? "The layer had no name of its own, so it now shows the new source's name." : undefined
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// --- addItemToComp: add a project item (footage, comp, solid) to a comp as a new layer ---
// args: comp target, itemId | itemName, startTime, layerName, position [x,y], moveToIndex,
//       aboveLayer / belowLayer (layer names)
function addItemToComp(args) {
    var undoOpen = false;
    try {
        var comp = mcpFindComp(args);
        var item = mcpFindItem(args, "itemId", "itemName", null, "item");
        if (!(mcpIsAVItem(item))) { throw new Error("'" + item.name + "' cannot be added as a layer"); }
        if (item === comp) { throw new Error("A comp cannot contain itself"); }
        app.beginUndoGroup("MCP Add Item To Comp");
        undoOpen = true;
        var layer = comp.layers.add(item);
        if (args.startTime !== undefined && args.startTime !== null) { layer.startTime = args.startTime; }
        if (args.layerName) { layer.name = args.layerName; }
        if (args.position) { layer.property("ADBE Transform Group").property("ADBE Position").setValue(args.position.length > 2 ? args.position : [args.position[0], args.position[1]]); }
        if (args.aboveLayer || args.belowLayer) {
            var ref = mcpFindLayer(comp, { layerName: args.aboveLayer || args.belowLayer });
            if (args.aboveLayer) { layer.moveBefore(ref); } else { layer.moveAfter(ref); }
        } else if (args.moveToIndex) {
            // A new layer starts at index 1; moving it after the layer now at idx puts it at idx
            var idx = Math.max(1, Math.min(comp.numLayers, args.moveToIndex));
            if (idx > 1) { layer.moveAfter(comp.layer(idx)); }
        }
        return JSON.stringify({
            status: "success",
            message: "Added '" + item.name + "' to '" + comp.name + "'",
            layer: { index: layer.index, name: layer.name, inPoint: mcpRound(layer.inPoint), outPoint: mcpRound(layer.outPoint), startTime: mcpRound(layer.startTime) },
            source: mcpItemInfo(item)
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// --- duplicateComposition: duplicate a comp, optionally with its nested comps (a fully separate copy) ---
// args: comp target, newName, duplicateNested (default false), nestedSuffix (default " copy"), folder
function duplicateComposition(args) {
    var undoOpen = false;
    try {
        var comp = mcpFindComp(args);
        app.beginUndoGroup("MCP Duplicate Composition");
        undoOpen = true;
        var copy = comp.duplicate();
        if (args.newName) { copy.name = args.newName; }
        var folder = args.folder ? mcpFindOrCreateFolder(args.folder) : null;
        if (folder) { copy.parentFolder = folder; }
        var nested = [];
        if (args.duplicateNested) {
            var suffix = (args.nestedSuffix !== undefined && args.nestedSuffix !== null) ? args.nestedSuffix : " copy";
            var map = {};
            var deepCopy = function (c) {
                for (var i = 1; i <= c.numLayers; i++) {
                    var l = c.layer(i);
                    if (!(l instanceof AVLayer) || !(l.source instanceof CompItem)) { continue; }
                    var src = l.source;
                    var dup = map[src.id];
                    if (!dup) {
                        dup = src.duplicate();
                        dup.name = src.name + suffix;
                        if (folder) { dup.parentFolder = folder; }
                        map[src.id] = dup;
                        nested.push({ original: src.name, copy: dup.name, id: dup.id });
                        deepCopy(dup);
                    }
                    var keepName = l.name;
                    var hadOwnName = (l.name !== src.name);
                    l.replaceSource(dup, false);
                    if (hadOwnName) { l.name = keepName; } else { l.name = src.name; }
                }
            };
            deepCopy(copy);
        }
        return JSON.stringify({
            status: "success",
            message: "Duplicated '" + comp.name + "' as '" + copy.name + "'" + (nested.length ? " with " + nested.length + " nested comp(s)" : ""),
            original: mcpItemInfo(comp),
            copy: mcpItemInfo(copy),
            nestedCopies: nested,
            note: args.duplicateNested ? "Layers inside the copies keep their original names." :
                "Nested comps are shared with the original (changing them changes both); use duplicateNested: true for a fully separate copy."
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// --- getMasks: read a layer's masks with their path points ---
// args: comp/layer target, timeInSeconds (default current time), compSpace (also give points in comp
//       coordinates), maskName (only that mask)
function getMasks(args) {
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        var t = (args.timeInSeconds !== undefined && args.timeInSeconds !== null) ? args.timeInSeconds : comp.time;
        var group = layer.property("ADBE Mask Parade");
        if (!group) { throw new Error("Layer '" + layer.name + "' cannot have masks"); }
        var modes = {};
        modes[MaskMode.NONE] = "none"; modes[MaskMode.ADD] = "add"; modes[MaskMode.SUBTRACT] = "subtract";
        modes[MaskMode.INTERSECT] = "intersect"; modes[MaskMode.LIGHTEN] = "lighten"; modes[MaskMode.DARKEN] = "darken";
        modes[MaskMode.DIFFERENCE] = "difference";
        var round2 = function (pts) { var o = []; for (var k = 0; k < pts.length; k++) { o.push([mcpRound(pts[k][0]), mcpRound(pts[k][1])]); } return o; };
        var masks = [], warnings = [];
        for (var i = 1; i <= group.numProperties; i++) {
            var m = group.property(i);
            if (args.maskName && m.name !== args.maskName) { continue; }
            var pathProp = m.property("ADBE Mask Shape");
            var shape = pathProp.valueAtTime(t, false);
            var info = {
                index: i,
                name: m.name,
                mode: modes[m.maskMode] || String(m.maskMode),
                inverted: m.inverted,
                closed: shape.closed,
                vertices: round2(shape.vertices),
                inTangents: round2(shape.inTangents),
                outTangents: round2(shape.outTangents),
                pathKeyframes: pathProp.numKeys,
                opacity: mcpRound(m.property("ADBE Mask Opacity").valueAtTime(t, false)),
                feather: mcpPlainValue(m.property("ADBE Mask Feather").valueAtTime(t, false)),
                expansion: mcpRound(m.property("ADBE Mask Offset").valueAtTime(t, false))
            };
            if (pathProp.expressionEnabled) { info.pathExpression = pathProp.expression; }
            if (shape.vertices.length) { info.bounds = mcpBox(shape.vertices); }
            if (args.compSpace && shape.vertices.length) {
                var pts = mcpToComp(layer, shape.vertices, t);
                if (pts) { info.compVertices = round2(pts); info.compBounds = mcpBox(pts); }
                else { warnings.push("Comp coordinates need an unlocked layer that can take effects; '" + layer.name + "' cannot."); }
            }
            masks.push(info);
        }
        if (args.maskName && !masks.length) { throw new Error("No mask named '" + args.maskName + "' on layer '" + layer.name + "'"); }
        return JSON.stringify({
            status: "success",
            composition: comp.name,
            layer: { index: layer.index, name: layer.name },
            timeInSeconds: mcpRound(t),
            space: "Vertices and tangents are in layer coordinates (tangents relative to their vertex)" + (args.compSpace ? "; compVertices in comp coordinates" : ""),
            numMasks: masks.length,
            masks: masks,
            warnings: warnings
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- addMask: add a mask, or change an existing one (by maskName), optionally as a keyframe ---
// args: comp/layer target; shape: rectangle | ellipse | polygon | path; rect {x, y, width, height}
//       (rectangle/ellipse; x,y = top-left), roundness (rectangle corner radius), vertices (+ inTangents,
//       outTangents for path, relative to the vertex), closed; space: layer | comp; maskName, mode, inverted,
//       feather (number or [x,y]), opacity, expansion, color [r,g,b] 0-1, locked; time (set the path as a keyframe)
function mcpMaskShape(args) {
    var type = args.shape || (args.vertices ? (args.inTangents || args.outTangents ? "path" : "polygon") : "rectangle");
    var v = [], ti = [], to = [];
    if (type === "rectangle" || type === "ellipse") {
        var r = args.rect;
        if (!r || !(r.width > 0) || !(r.height > 0)) { throw new Error("rect {x, y, width, height} with a positive width and height is needed for a " + type); }
        var x0 = r.x || 0, y0 = r.y || 0, x1 = x0 + r.width, y1 = y0 + r.height;
        if (type === "ellipse") {
            var K = 0.5522847498, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = r.width / 2, ry = r.height / 2;
            v = [[cx, y0], [x1, cy], [cx, y1], [x0, cy]];
            ti = [[-rx * K, 0], [0, -ry * K], [rx * K, 0], [0, ry * K]];
            to = [[rx * K, 0], [0, ry * K], [-rx * K, 0], [0, -ry * K]];
        } else {
            var rad = Math.max(0, Math.min(args.roundness || 0, r.width / 2, r.height / 2));
            if (rad > 0) {
                var k = rad * 0.5522847498;
                v = [[x0 + rad, y0], [x1 - rad, y0], [x1, y0 + rad], [x1, y1 - rad], [x1 - rad, y1], [x0 + rad, y1], [x0, y1 - rad], [x0, y0 + rad]];
                ti = [[-k, 0], [0, 0], [0, -k], [0, 0], [k, 0], [0, 0], [0, k], [0, 0]];
                to = [[0, 0], [k, 0], [0, 0], [0, k], [0, 0], [-k, 0], [0, 0], [0, -k]];
            } else {
                v = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
            }
        }
    } else if (type === "polygon" || type === "path") {
        if (!args.vertices || args.vertices.length < 2) { throw new Error("vertices with at least 2 points are needed for a " + type); }
        v = args.vertices;
        if (type === "path") {
            ti = args.inTangents || [];
            to = args.outTangents || [];
            if ((ti.length && ti.length !== v.length) || (to.length && to.length !== v.length)) {
                throw new Error("inTangents and outTangents need one entry per vertex (" + v.length + ")");
            }
        }
    } else {
        throw new Error("shape must be rectangle, ellipse, polygon or path");
    }
    for (var i = 0; i < v.length; i++) {
        if (!(v[i] instanceof Array) || v[i].length < 2 || isNaN(v[i][0]) || isNaN(v[i][1])) { throw new Error("vertex " + i + " is not an [x, y] point"); }
    }
    while (ti.length < v.length) { ti.push([0, 0]); }
    while (to.length < v.length) { to.push([0, 0]); }
    return { type: type, vertices: v, inTangents: ti, outTangents: to };
}

// Comp coordinates -> layer coordinates for a 2D layer (parents included), from toComp of three points.
// Tangents are directions, so only the linear part is applied to them.
function mcpCompToLayerMap(layer, time) {
    var p = mcpToComp(layer, [[0, 0], [100, 0], [0, 100]], time);
    if (!p) { return null; }
    var a = (p[1][0] - p[0][0]) / 100, b = (p[1][1] - p[0][1]) / 100;   // layer x axis in comp
    var c = (p[2][0] - p[0][0]) / 100, d = (p[2][1] - p[0][1]) / 100;   // layer y axis in comp
    var det = a * d - b * c;
    if (Math.abs(det) < 1e-9) { return null; }
    return {
        point: function (q) { var x = q[0] - p[0][0], y = q[1] - p[0][1]; return [(d * x - c * y) / det, (-b * x + a * y) / det]; },
        vector: function (q) { return [(d * q[0] - c * q[1]) / det, (-b * q[0] + a * q[1]) / det]; }
    };
}

// ===================== Keyframes with curves, layer order, nulls, paths =====================

// Named curves as cubic-bezier control points, the way CSS and motion guides write them
var MCP_CURVES = { easyEase: [0.3333, 0, 0.6667, 1], accelerate: [0.7, 0, 0.84, 0], decelerate: [0.16, 1, 0.3, 1], inOut: [0.76, 0, 0.24, 1] };

// An ease argument: 'linear', 'hold', a named curve or [x1, y1, x2, y2]
function mcpParseEase(ease) {
    if (ease === "linear" || ease === "hold") { return ease; }
    if (typeof ease === "string") {
        if (MCP_CURVES.hasOwnProperty(ease)) { return MCP_CURVES[ease]; }
        throw new Error("Unknown ease '" + ease + "'. Use linear, hold, easyEase, accelerate, decelerate, inOut or a cubic-bezier [x1, y1, x2, y2]");
    }
    if (!(ease instanceof Array) || ease.length !== 4) { throw new Error("A curve is [x1, y1, x2, y2], e.g. [0.16, 1, 0.3, 1]"); }
    for (var i = 0; i < 4; i++) { if (typeof ease[i] !== "number" || isNaN(ease[i])) { throw new Error("A curve needs four numbers: [x1, y1, x2, y2]"); } }
    if (ease[0] < 0 || ease[0] > 1 || ease[2] < 0 || ease[2] > 1) { throw new Error("x1 and x2 of a curve must be between 0 and 1"); }
    return ease;
}

// How far a property goes from key k to key k + 1, in the units After Effects measures its speed in, per ease dimension
function mcpKeyDistance(prop, k) {
    var type = prop.propertyValueType, i, d, sum = 0;
    if (type === PropertyValueType.SHAPE) { return [1]; } // progress between the two paths
    var a = prop.keyValue(k), b = prop.keyValue(k + 1);
    if (type === PropertyValueType.COLOR) {
        for (i = 0; i < a.length; i++) { sum += (b[i] - a[i]) * (b[i] - a[i]); }
        return [255 * Math.sqrt(sum)];
    }
    if (type === PropertyValueType.TwoD_SPATIAL || type === PropertyValueType.ThreeD_SPATIAL) {
        // length of the motion path, which can be curved
        var out = prop.keyOutSpatialTangent(k), inn = prop.keyInSpatialTangent(k + 1), prev = a, steps = 100;
        for (var s = 1; s <= steps; s++) {
            var t = s / steps, u = 1 - t, pt = [], seg = 0;
            for (i = 0; i < a.length; i++) {
                var o = out[i] || 0, n = inn[i] || 0;
                pt[i] = u * u * u * a[i] + 3 * u * u * t * (a[i] + o) + 3 * u * t * t * (b[i] + n) + t * t * t * b[i];
                seg += (pt[i] - prev[i]) * (pt[i] - prev[i]);
            }
            sum += Math.sqrt(seg);
            prev = pt;
        }
        return [sum];
    }
    if (a instanceof Array) { d = []; for (i = 0; i < a.length; i++) { d.push(b[i] - a[i]); } return d; }
    if (typeof a === "number") { return [b - a]; }
    throw new Error("Property '" + prop.name + "' only takes hold keyframes");
}

// Shape the movement from key k to key k + 1. The other side of both keys stays as it is.
function mcpApplyEase(prop, k, ease) {
    var I = KeyframeInterpolationType;
    if (ease === "hold") { prop.setInterpolationTypeAtKey(k, prop.keyInInterpolationType(k), I.HOLD); return; }
    if (k >= prop.numKeys) { return; }
    var type = ease === "linear" ? I.LINEAR : I.BEZIER;
    if (!prop.isInterpolationTypeValid(type)) { throw new Error("Property '" + prop.name + "' only takes hold keyframes"); }
    prop.setInterpolationTypeAtKey(k, prop.keyInInterpolationType(k), type);
    prop.setInterpolationTypeAtKey(k + 1, type, prop.keyOutInterpolationType(k + 1));
    if (ease === "linear") { return; }
    for (var j = k; j <= k + 1; j++) { // otherwise one side drags the other side along
        if (prop.keyTemporalAutoBezier(j)) { prop.setTemporalAutoBezierAtKey(j, false); }
        if (prop.keyTemporalContinuous(j)) { prop.setTemporalContinuousAtKey(j, false); }
    }
    // A vertical handle (x 0) has no finite speed: a tiny width keeps its height
    var x1 = Math.max(ease[0], 0.001), x2 = Math.min(ease[2], 0.999);
    var time = prop.keyTime(k + 1) - prop.keyTime(k), dist = mcpKeyDistance(prop, k), out = [], inn = [];
    var spatial = prop.propertyValueType === PropertyValueType.TwoD_SPATIAL || prop.propertyValueType === PropertyValueType.ThreeD_SPATIAL;
    if (Math.min(ease[1], ease[3]) < 0 || Math.max(ease[1], ease[3]) > 1) {
        if (spatial || prop.propertyValueType === PropertyValueType.COLOR || prop.propertyValueType === PropertyValueType.SHAPE) {
            mcpAddLayerWarning("'" + prop.name + "' only follows curves with y1 and y2 between 0 and 1 in After Effects, so this movement differs from the curve and does not overshoot. To overshoot, add a keyframe past the target.");
        }
    }
    for (var d = 0; d < prop.keyOutTemporalEase(k).length; d++) {
        var v = (dist[d] || 0) / time, v1 = v * ease[1] / x1, v2 = v * (1 - ease[3]) / (1 - x2);
        if (spatial) { v1 = Math.max(0, v1); v2 = Math.max(0, v2); }
        out.push(new KeyframeEase(v1, Math.max(0.1, x1 * 100)));
        inn.push(new KeyframeEase(v2, Math.max(0.1, (1 - x2) * 100)));
    }
    prop.setTemporalEaseAtKey(k, prop.keyInTemporalEase(k), out);
    prop.setTemporalEaseAtKey(k + 1, inn, prop.keyOutTemporalEase(k + 1));
}

// A value from JSON as After Effects wants it: paths as Shape objects, text with its character styles kept
function mcpKeyValue(prop, value, time) {
    if (prop.propertyValueType === PropertyValueType.SHAPE) {
        if (!value || !value.vertices) { throw new Error("A path value is { vertices: [[x, y], ...], inTangents, outTangents, closed }"); }
        return mcpMakeShape(value);
    }
    if (prop.matchName === "ADBE Text Document" && typeof value === "string") {
        var doc = prop.valueAtTime(time, true);
        mcpSetTextKeepStyles(doc, value.replace(/\r\n|\n/g, "\r"), null);
        return doc;
    }
    return value;
}

function mcpMakeShape(def) {
    var v = def.vertices, n = v.length, closed = def.closed === true, i, inn = def.inTangents, out = def.outTangents;
    if ((inn && inn.length !== n) || (out && out.length !== n)) { throw new Error("inTangents and outTangents need one entry per point"); }
    if (def.smooth && !inn && !out) {
        inn = []; out = [];
        for (i = 0; i < n; i++) {
            var a = v[i > 0 ? i - 1 : (closed ? n - 1 : 0)], b = v[i < n - 1 ? i + 1 : (closed ? 0 : n - 1)];
            var end = !closed && (i === 0 || i === n - 1);
            var tx = end ? 0 : (b[0] - a[0]) / 6, ty = end ? 0 : (b[1] - a[1]) / 6;
            inn.push([-tx, -ty]); out.push([tx, ty]);
        }
    }
    var s = new Shape();
    s.vertices = v;
    if (inn) { s.inTangents = inn; }
    if (out) { s.outTangents = out; }
    s.closed = closed;
    return s;
}

function mcpKeyAt(prop, t) {
    if (!prop.numKeys) { return 0; }
    var k = prop.nearestKeyIndex(t);
    return Math.abs(prop.keyTime(k) - t) < 0.0005 ? k : 0;
}

function setKeyframes(args) {
    var undoOpen = false, prop = null, done = [], hadKeys = false, before = null;
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        prop = mcpFindProperty(layer, args.propertyName);
        if (prop.propertyType !== PropertyType.PROPERTY) { throw new Error("'" + args.propertyName + "' is a group, not a property. Give the path of a property in it, e.g. 'Effects/Gaussian Blur/Blurriness'"); }
        if (!prop.canVaryOverTime) { throw new Error("Property '" + prop.name + "' cannot be keyframed"); }
        var list = args.keyframes || [], keys = [], i, k;
        if (!list.length) { throw new Error("keyframes is empty"); }
        var common = mcpParseEase(args.ease === undefined || args.ease === null ? "linear" : args.ease);
        for (i = 0; i < list.length; i++) {
            var hasT = list[i].time !== undefined && list[i].time !== null, hasF = list[i].frame !== undefined && list[i].frame !== null;
            if (hasT === hasF) { throw new Error("Keyframe " + (i + 1) + " needs either time (seconds) or frame"); }
            if (list[i].value === undefined) { throw new Error("Keyframe " + (i + 1) + " has no value"); }
            var t = hasT ? list[i].time : list[i].frame * comp.frameDuration;
            keys.push({ t: t, v: list[i].value, e: (list[i].ease === undefined || list[i].ease === null) ? common : mcpParseEase(list[i].ease) });
            if (t < 0 || t >= comp.duration) { mcpAddLayerWarning("The keyframe at " + mcpRound(t) + "s is outside the composition (0 - " + mcpRound(comp.duration) + "s)"); }
        }
        keys.sort(function (a, b) { return a.t - b.t; });
        for (i = 1; i < keys.length; i++) { if (keys[i].t - keys[i - 1].t < 0.0005) { throw new Error("Two keyframes are at " + mcpRound(keys[i].t) + "s"); } }

        // Checked before anything changes: removed keyframes cannot be brought back
        if (!prop.isInterpolationTypeValid(KeyframeInterpolationType.BEZIER)) {
            for (i = 0; i < keys.length; i++) {
                if (keys[i].e instanceof Array) { throw new Error("Property '" + prop.name + "' only takes hold keyframes, so it cannot have a curve"); }
            }
        }

        app.beginUndoGroup("MCP Set Keyframes");
        undoOpen = true;
        hadKeys = prop.numKeys > 0;
        if (!hadKeys) { before = prop.value; }
        for (i = 0; i < keys.length; i++) {
            k = mcpKeyAt(prop, keys[i].t);
            var step = { t: keys[i].t, old: k ? prop.keyValue(k) : null, existed: k > 0 };
            prop.setValueAtTime(keys[i].t, mcpKeyValue(prop, keys[i].v, keys[i].t));
            done.push(step);
        }
        // New keys first, old ones after: removing the last key of Time Remap would hide the property
        if (args.replace !== false && hadKeys) {
            for (k = prop.numKeys; k >= 1; k--) {
                var keep = false;
                for (i = 0; i < keys.length; i++) { if (Math.abs(prop.keyTime(k) - keys[i].t) < 0.0005) { keep = true; } }
                if (!keep) { prop.removeKey(k); }
            }
        }
        // Straight motion paths unless asked: After Effects' automatic curves make a layer drift past a hold
        if (prop.propertyValueType === PropertyValueType.TwoD_SPATIAL || prop.propertyValueType === PropertyValueType.ThreeD_SPATIAL) {
            for (i = 0; i < keys.length; i++) {
                k = mcpKeyAt(prop, keys[i].t);
                if (args.smoothPath) { prop.setSpatialAutoBezierAtKey(k, true); }
                else {
                    var zero = [], dims = prop.keyInSpatialTangent(k).length;
                    for (var z = 0; z < dims; z++) { zero.push(0); }
                    prop.setSpatialAutoBezierAtKey(k, false);
                    prop.setSpatialContinuousAtKey(k, false);
                    prop.setSpatialTangentsAtKey(k, zero, zero);
                }
            }
        }
        for (i = 0; i < keys.length; i++) {
            k = mcpKeyAt(prop, keys[i].t);
            if (keys[i].e === "linear" && !prop.isInterpolationTypeValid(KeyframeInterpolationType.LINEAR)) { continue; } // text: hold only
            mcpApplyEase(prop, k, keys[i].e);
        }
        if (prop.expressionEnabled && prop.expression) {
            mcpAddLayerWarning("'" + prop.name + "' has an active expression, which can override the keyframes. Remove it with set-expression and an empty expression.");
        }
        return JSON.stringify({ status: "success", message: "Set " + keys.length + " keyframe(s) on '" + prop.name + "' of '" + layer.name + "'",
            layer: { name: layer.name, index: layer.index }, property: prop.name, totalKeys: prop.numKeys }, null, 2);
    } catch (error) {
        // Put things back: a half-made animation is worse than none
        for (var r = done.length - 1; r >= 0; r--) {
            try {
                if (done[r].existed) { prop.setValueAtTime(done[r].t, done[r].old); }
                else { prop.removeKey(mcpKeyAt(prop, done[r].t)); }
            } catch (e1) {}
        }
        if (done.length && !hadKeys) { try { prop.setValue(before); } catch (e2) {} }
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

function moveLayer(args) {
    var undoOpen = false;
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args), from = layer.index, given = 0;
        if (args.to) { given++; } if (args.toIndex) { given++; } if (args.aboveLayer) { given++; } if (args.belowLayer) { given++; }
        if (given !== 1) { throw new Error("Give exactly one of to ('top' or 'bottom'), toIndex, aboveLayer or belowLayer"); }
        if (layer.locked) { throw new Error("Layer '" + layer.name + "' is locked. Unlock it with set-layer-properties locked: false first."); }
        var ref = null;
        if (args.aboveLayer || args.belowLayer) {
            ref = mcpFindLayer(comp, { layerName: args.aboveLayer || args.belowLayer });
            if (ref === layer) { throw new Error("A layer cannot be placed next to itself"); }
        }
        if (args.toIndex && (args.toIndex < 1 || args.toIndex > comp.numLayers)) { throw new Error("toIndex must be between 1 and " + comp.numLayers); }
        if (args.to && args.to !== "top" && args.to !== "bottom") { throw new Error("to must be 'top' or 'bottom'"); }
        app.beginUndoGroup("MCP Move Layer");
        undoOpen = true;
        if (args.to === "top") { layer.moveToBeginning(); }
        else if (args.to === "bottom") { layer.moveToEnd(); }
        else if (args.aboveLayer) { layer.moveBefore(ref); }
        else if (args.belowLayer) { layer.moveAfter(ref); }
        else if (args.toIndex < from) { layer.moveBefore(comp.layer(args.toIndex)); }
        else if (args.toIndex > from) { layer.moveAfter(comp.layer(args.toIndex)); }
        var order = [];
        for (var i = 1; i <= comp.numLayers; i++) { order.push(comp.layer(i).name); }
        return JSON.stringify({ status: "success", message: "'" + layer.name + "' moved from " + from + " to " + layer.index,
            layer: { name: layer.name, index: layer.index }, previousIndex: from, order: order }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

function createNull(args) {
    var undoOpen = false, nul = null, source = null;
    try {
        var comp = mcpFindComp(args), kids = [], i;
        var names = args.childLayerNames || [], idx = args.childLayerIndices || [];
        for (i = 0; i < names.length; i++) { kids.push(mcpFindLayer(comp, { layerName: names[i] })); }
        for (i = 0; i < idx.length; i++) { kids.push(mcpFindLayer(comp, { layerIndex: idx[i] })); }
        for (i = 0; i < kids.length; i++) { if (kids[i].locked) { throw new Error("Layer '" + kids[i].name + "' is locked"); } }
        app.beginUndoGroup("MCP Create Null");
        undoOpen = true;
        nul = comp.layers.addNull(comp.duration);
        source = nul.source;
        nul.name = args.name || "Null";
        if (args.threeDLayer) { nul.threeDLayer = true; }
        nul.property("Position").setValue(args.position || [comp.width / 2, comp.height / 2]);
        var start = args.startTime || 0;
        nul.startTime = start;
        mcpSetNewLayerEnd(nul, comp, start, args.duration);
        var linked = [];
        for (i = 0; i < kids.length; i++) {
            if (kids[i].parent) { mcpAddLayerWarning("'" + kids[i].name + "' was parented to '" + kids[i].parent.name + "'; its parent is now the null"); }
            kids[i].parent = nul;
            linked.push(kids[i].name);
        }
        return JSON.stringify({ status: "success", message: "Null '" + nul.name + "' created" + (linked.length ? ", parent of " + linked.length + " layer(s)" : ""),
            layer: { name: nul.name, index: nul.index, type: "null", inPoint: nul.inPoint, outPoint: nul.outPoint, position: nul.property("Position").value, threeDLayer: nul.threeDLayer },
            children: linked }, null, 2);
    } catch (error) {
        mcpRemoveQuietly(nul);
        mcpRemoveQuietly(source);
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// Add Trim Paths to a shape layer (or to one of its groups), or change the one that is there
function mcpTrimPaths(layer, args, comp) {
    var contents = layer.property("ADBE Root Vectors Group"), i;
    if (!contents) { throw new Error("Layer '" + layer.name + "' is not a shape layer"); }
    if (args.groupName) {
        var group = contents.property(args.groupName);
        if (!group || group.matchName !== "ADBE Vector Group") { throw new Error("No shape group named '" + args.groupName + "' on '" + layer.name + "'"); }
        contents = group.property("ADBE Vectors Group");
    }
    var s = (args.start === undefined || args.start === null) ? 0 : args.start, e = (args.end === undefined || args.end === null) ? 100 : args.end;
    var an = args.animate, ease = null;
    if (an) {
        if (!(an.duration > 0)) { throw new Error("animate.duration must be above 0"); }
        if (an.direction && an.direction !== "draw" && an.direction !== "erase") { throw new Error("animate.direction must be draw or erase"); }
        if (an.from && an.from !== "start" && an.from !== "end" && an.from !== "center") { throw new Error("animate.from must be start, end or center"); }
        ease = mcpParseEase(an.ease === undefined || an.ease === null ? "easyEase" : an.ease);
    }
    var trim = null, created = false;
    for (i = 1; i <= contents.numProperties; i++) { if (contents.property(i).matchName === "ADBE Vector Filter - Trim") { trim = contents.property(i); break; } }
    if (!trim) { trim = contents.addProperty("ADBE Vector Filter - Trim"); created = true; }
    var pS = trim.property("ADBE Vector Trim Start"), pE = trim.property("ADBE Vector Trim End"), pO = trim.property("ADBE Vector Trim Offset");
    function still(p, v) { while (p.numKeys) { p.removeKey(1); } p.setValue(v); }
    function move(p, a, b) {
        var t0 = an.startTime || 0, t1 = t0 + an.duration;
        while (p.numKeys) { p.removeKey(1); }
        p.setValueAtTime(t0, a); p.setValueAtTime(t1, b);
        mcpApplyEase(p, 1, ease);
        if (t1 > comp.duration) { mcpAddLayerWarning("The trim animation ends at " + mcpRound(t1) + "s, after the composition (" + mcpRound(comp.duration) + "s)"); }
    }
    // An existing trim keeps what is not given
    if (an || created || args.start !== undefined) { still(pS, s); }
    if (an || created || args.end !== undefined) { still(pE, e); }
    if (args.offset !== undefined && args.offset !== null) { still(pO, args.offset); }
    if (args.multipleShapes) { trim.property("ADBE Vector Trim Type").setValue(args.multipleShapes === "individually" ? 2 : 1); }
    if (an) {
        var erase = an.direction === "erase", from = an.from || "start", mid = (s + e) / 2;
        if (from === "center") {
            move(pS, erase ? s : mid, erase ? mid : s);
            move(pE, erase ? e : mid, erase ? mid : e);
        } else if (from === "start") {
            if (erase) { move(pS, s, e); } else { move(pE, s, e); }
        } else {
            if (erase) { move(pE, e, s); } else { move(pS, e, s); }
        }
    }
    return { name: trim.name, created: created, propertyPath: "Contents/" + (args.groupName ? args.groupName + "/Contents/" : "") + trim.name + "/End" };
}

function trimPaths(args) {
    var undoOpen = false;
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        app.beginUndoGroup("MCP Trim Paths");
        undoOpen = true;
        var info = mcpTrimPaths(layer, args, comp);
        return JSON.stringify({ status: "success", message: (info.created ? "Added" : "Changed") + " Trim Paths on '" + layer.name + "'",
            layer: { name: layer.name, index: layer.index }, trim: info }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

function createPathLayer(args) {
    var undoOpen = false, layer = null;
    try {
        var comp = mcpFindComp(args), pts = args.points || [], i;
        if (pts.length < 2) { throw new Error("points needs at least two points"); }
        var caps = { butt: 1, round: 2, projecting: 3 }, joins = { miter: 1, round: 2, bevel: 3 };
        var cap = caps[args.lineCap || "butt"], join = joins[args.lineJoin || "miter"];
        if (!cap) { throw new Error("lineCap must be butt, round or projecting"); }
        if (!join) { throw new Error("lineJoin must be miter, round or bevel"); }
        var shape = mcpMakeShape({ vertices: pts, inTangents: args.inTangents, outTangents: args.outTangents, smooth: args.smooth, closed: args.closed });
        app.beginUndoGroup("MCP Create Path Layer");
        undoOpen = true;
        layer = comp.layers.addShape();
        layer.name = args.name || "Path";
        var group = layer.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
        group.name = "Path";
        var inGroup = group.property("ADBE Vectors Group");
        var pathGroup = inGroup.addProperty("ADBE Vector Shape - Group");
        pathGroup.name = "Path";
        pathGroup.property("ADBE Vector Shape").setValue(shape);
        var width = (args.strokeWidth === undefined || args.strokeWidth === null) ? 4 : args.strokeWidth;
        if (width > 0) {
            var stroke = inGroup.addProperty("ADBE Vector Graphic - Stroke");
            stroke.name = "Stroke";
            stroke.property("ADBE Vector Stroke Color").setValue(args.strokeColor || [1, 1, 1]);
            stroke.property("ADBE Vector Stroke Width").setValue(width);
            stroke.property("ADBE Vector Stroke Line Cap").setValue(cap);
            stroke.property("ADBE Vector Stroke Line Join").setValue(join);
            if (args.dash && args.dash.length) {
                var dashes = stroke.property("ADBE Vector Stroke Dashes");
                dashes.addProperty("ADBE Vector Stroke Dash 1").setValue(args.dash[0]);
                dashes.addProperty("ADBE Vector Stroke Gap 1").setValue(args.dash.length > 1 ? args.dash[1] : args.dash[0]);
            }
        }
        if (args.fillColor) {
            var fill = inGroup.addProperty("ADBE Vector Graphic - Fill");
            fill.name = "Fill";
            fill.property("ADBE Vector Fill Color").setValue(args.fillColor);
        } else if (!(width > 0)) { mcpAddLayerWarning("The path has no stroke and no fill, so it is invisible"); }
        // The pivot is the middle of the points; path coordinates stay comp coordinates
        var x0 = pts[0][0], x1 = x0, y0 = pts[0][1], y1 = y0;
        for (i = 1; i < pts.length; i++) {
            x0 = Math.min(x0, pts[i][0]); x1 = Math.max(x1, pts[i][0]); y0 = Math.min(y0, pts[i][1]); y1 = Math.max(y1, pts[i][1]);
        }
        var mid = [(x0 + x1) / 2, (y0 + y1) / 2];
        layer.property("Anchor Point").setValue(mid);
        layer.property("Position").setValue(mid);
        var start = args.startTime || 0, trim = null;
        layer.startTime = start;
        mcpSetNewLayerEnd(layer, comp, start, args.duration);
        if (args.animate) { trim = mcpTrimPaths(layer, { animate: args.animate }, comp); }
        return JSON.stringify({ status: "success", message: "Path layer '" + layer.name + "' created",
            layer: { name: layer.name, index: layer.index, type: "shape", inPoint: layer.inPoint, outPoint: layer.outPoint, position: layer.property("Position").value },
            pathProperty: "Contents/Path/Contents/Path/Path", trim: trim }, null, 2);
    } catch (error) {
        mcpRemoveQuietly(layer);
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// Set the anchor point ([x, y] in the layer, or a place like 'center' or 'bottomLeft'). With keep the layer stays
// where it is, as with the Pan Behind tool.
function mcpSetAnchor(layer, anchor, keep, time) {
    var prop = layer.property("ADBE Transform Group").property("ADBE Anchor Point"), target = anchor, i, k;
    if (!prop) { throw new Error("Layer '" + layer.name + "' has no anchor point"); }
    if (typeof anchor === "string") {
        var at = { topLeft: [0, 0], top: [0.5, 0], topRight: [1, 0], left: [0, 0.5], center: [0.5, 0.5], right: [1, 0.5], bottomLeft: [0, 1], bottom: [0.5, 1], bottomRight: [1, 1] }[anchor];
        if (!at) { throw new Error("anchorPoint must be [x, y] or one of: center, top, bottom, left, right, topLeft, topRight, bottomLeft, bottomRight"); }
        if (!layer.sourceRectAtTime) { throw new Error("Layer '" + layer.name + "' has no visible area; give anchorPoint as [x, y]"); }
        var r = layer.sourceRectAtTime(time, false);
        target = [r.left + r.width * at[0], r.top + r.height * at[1]];
    }
    var old = prop.valueAtTime(time, false);
    if (target.length < 3) { target = [target[0], target[1], old.length > 2 ? old[2] : 0]; }
    while (prop.numKeys) { prop.removeKey(1); }
    prop.setValue(target);
    if (!keep) { return; }
    var tg = layer.property("ADBE Transform Group"), pos = tg.property("ADBE Position"), sc = tg.property("ADBE Scale"), rot = tg.property("ADBE Rotate Z");
    var turned = false;
    if (layer.threeDLayer) {
        var o = tg.property("ADBE Orientation").value;
        turned = o[0] !== 0 || o[1] !== 0 || o[2] !== 0 || tg.property("ADBE Rotate X").value !== 0 || tg.property("ADBE Rotate Y").value !== 0;
    }
    if (pos.dimensionsSeparated || turned || (pos.expressionEnabled && pos.expression)) {
        mcpAddLayerWarning("The layer could not be kept in place (separated dimensions, a 3D turn or an expression on Position); check its position");
        return;
    }
    if (sc.numKeys || rot.numKeys) { mcpAddLayerWarning("Scale or Rotation is animated: the layer is kept in place at " + mcpRound(time) + "s, and moves around its new anchor elsewhere"); }
    var s = sc.valueAtTime(time, false), a = rot.valueAtTime(time, false) * Math.PI / 180;
    var dx = (target[0] - old[0]) * s[0] / 100, dy = (target[1] - old[1]) * s[1] / 100;
    var mx = dx * Math.cos(a) - dy * Math.sin(a), my = dx * Math.sin(a) + dy * Math.cos(a);
    function shifted(v) { var n = [v[0] + mx, v[1] + my]; for (i = 2; i < v.length; i++) { n.push(v[i]); } return n; }
    if (pos.numKeys) { for (k = 1; k <= pos.numKeys; k++) { pos.setValueAtKey(k, shifted(pos.keyValue(k))); } }
    else { pos.setValue(shifted(pos.value)); }
}

function addMask(args) {
    var undoOpen = false;
    try {
        var comp = mcpFindComp(args);
        var layer = mcpFindLayer(comp, args);
        var group = layer.property("ADBE Mask Parade");
        if (!group || !group.canAddProperty("ADBE Mask Atom")) { throw new Error("Layer '" + layer.name + "' cannot have masks (cameras, lights and audio-only layers cannot)"); }
        var modes = { none: MaskMode.NONE, add: MaskMode.ADD, subtract: MaskMode.SUBTRACT, intersect: MaskMode.INTERSECT,
                      lighten: MaskMode.LIGHTEN, darken: MaskMode.DARKEN, difference: MaskMode.DIFFERENCE };
        if (args.mode !== undefined && modes[args.mode] === undefined) { throw new Error("mode must be one of: none, add, subtract, intersect, lighten, darken, difference"); }
        var t = (args.time !== undefined && args.time !== null) ? args.time : comp.time;

        // Existing mask with that name: change it
        var mask = null, i;
        if (args.maskName) {
            for (i = 1; i <= group.numProperties; i++) { if (group.property(i).name === args.maskName) { mask = group.property(i); break; } }
        }
        var hasShape = !!(args.shape || args.rect || args.vertices);
        if (!mask && !hasShape) { throw new Error(args.maskName ? "No mask named '" + args.maskName + "' on '" + layer.name + "'; give a shape to add it" : "Give a shape (rect or vertices)"); }

        var warnings = [], shapeInfo = null, shape = null;
        if (hasShape) {
            shapeInfo = mcpMaskShape(args);
            var v = shapeInfo.vertices, ti = shapeInfo.inTangents, to = shapeInfo.outTangents;
            if (args.space === "comp") {
                if (layer.threeDLayer) { warnings.push("3D layer: comp coordinates are converted as if the layer were flat and facing the camera"); }
                var map = mcpCompToLayerMap(layer, t);
                if (!map) { throw new Error("Comp coordinates need an unlocked layer that can take effects and is not scaled to 0; use space: layer"); }
                var nv = [], nti = [], nto = [];
                for (i = 0; i < v.length; i++) { nv.push(map.point(v[i])); nti.push(map.vector(ti[i])); nto.push(map.vector(to[i])); }
                v = nv; ti = nti; to = nto;
            }
            shape = new Shape();
            shape.vertices = v; shape.inTangents = ti; shape.outTangents = to;
            shape.closed = args.closed !== false;
        }

        app.beginUndoGroup("MCP Mask");
        undoOpen = true;
        var created = false;
        if (!mask) {
            mask = group.addProperty("ADBE Mask Atom");
            created = true;
            if (args.maskName) { mask.name = args.maskName; }
        }
        if (shape) {
            var pathProp = mask.property("ADBE Mask Shape");
            if (args.time !== undefined && args.time !== null) {
                pathProp.setValueAtTime(args.time, shape);
            } else if (pathProp.numKeys > 0) {
                pathProp.setValueAtTime(comp.time, shape);
                warnings.push("The mask path is animated, so a keyframe was set at the current time (" + mcpRound(comp.time) + " s)");
            } else {
                pathProp.setValue(shape);
            }
        }
        if (args.mode !== undefined) { mask.maskMode = modes[args.mode]; }
        if (args.inverted !== undefined) { mask.inverted = !!args.inverted; }
        if (args.feather !== undefined) {
            var f = (args.feather instanceof Array) ? args.feather : [args.feather, args.feather];
            mask.property("ADBE Mask Feather").setValue(f);
        }
        if (args.opacity !== undefined) { mask.property("ADBE Mask Opacity").setValue(args.opacity); }
        if (args.expansion !== undefined) { mask.property("ADBE Mask Offset").setValue(args.expansion); }
        if (args.color) { mask.color = args.color; }
        if (args.locked !== undefined) { mask.locked = !!args.locked; }

        var read = JSON.parse(getMasks({ compName: comp.name, compIndex: undefined, layerIndex: layer.index, maskName: mask.name, timeInSeconds: t }));
        var res = {
            status: "success",
            message: (created ? "Added mask '" : "Changed mask '") + mask.name + "' on '" + layer.name + "'",
            composition: comp.name,
            layer: { index: layer.index, name: layer.name },
            mask: read.masks ? read.masks[0] : null,
            warnings: warnings
        };
        if (shapeInfo) { res.shape = shapeInfo.type; }
        if (shape && args.time !== undefined && args.time !== null) { res.keyframeAt = mcpRound(args.time); }
        return JSON.stringify(res, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// --- addTextAnimator: a text animator with properties and a range or expression selector, optionally
// animated as a letter-by-letter (word, line) entrance or exit ---
// args: comp/layer (text layer); name; properties {opacity, position, scale, rotation, blur, tracking, skew,
//       fillColor, strokeColor, strokeWidth, anchorPoint}; basedOn; selector range|expression, amountExpression;
//       animate {startTime, duration, direction in|out, order forward|backward|random, softness 0-100, ease,
//       randomSeed}; anchorGrouping character|word|line|all, groupingAlignment [x,y]; replace (same name)
function addTextAnimator(args) {
    var undoOpen = false, layer = null, animIndex = 0;
    try {
        var comp = mcpFindComp(args);
        layer = mcpFindLayer(comp, args);
        if (!(layer instanceof TextLayer)) { throw new Error("'" + layer.name + "' is not a text layer"); }
        var P = args.properties || {};
        var propMap = {
            opacity: "ADBE Text Opacity", position: "ADBE Text Position 3D", scale: "ADBE Text Scale 3D",
            rotation: "ADBE Text Rotation", blur: "ADBE Text Blur", tracking: "ADBE Text Tracking Amount",
            skew: "ADBE Text Skew", fillColor: "ADBE Text Fill Color", strokeColor: "ADBE Text Stroke Color",
            strokeWidth: "ADBE Text Stroke Width", anchorPoint: "ADBE Text Anchor Point 3D"
        };
        var keys = [], k;
        for (k in P) {
            if (!P.hasOwnProperty(k)) { continue; }
            if (!propMap[k]) { throw new Error("Unknown animator property '" + k + "'. Use: opacity, position, scale, rotation, blur, tracking, skew, fillColor, strokeColor, strokeWidth, anchorPoint"); }
            keys.push(k);
        }
        if (!keys.length) { throw new Error("Give at least one property, e.g. properties: {opacity: 0}"); }
        var basedOnMap = { characters: 1, charactersExcludingSpaces: 2, words: 3, lines: 4 };
        var basedOn = basedOnMap[args.basedOn || "characters"];
        if (!basedOn) { throw new Error("basedOn must be characters, charactersExcludingSpaces, words or lines"); }
        var selType = args.selector || "range";
        if (selType !== "range" && selType !== "expression") { throw new Error("selector must be range or expression"); }
        if (selType === "expression" && !args.amountExpression) { throw new Error("amountExpression is needed for an expression selector"); }
        var A = args.animate;
        if (A) {
            if (selType !== "range") { throw new Error("animate works with the range selector; an expression selector animates through its expression"); }
            if (!(A.duration > 0)) { throw new Error("animate.duration must be more than 0"); }
            if (A.direction && A.direction !== "in" && A.direction !== "out") { throw new Error("animate.direction must be in or out"); }
            if (A.order && A.order !== "forward" && A.order !== "backward" && A.order !== "random") { throw new Error("animate.order must be forward, backward or random"); }
        }

        app.beginUndoGroup("MCP Text Animator");
        undoOpen = true;
        var textProps = layer.property("ADBE Text Properties");
        var anims = textProps.property("ADBE Text Animators");
        var name = args.name || "Animator " + (anims.numProperties + 1);
        var replaced = false;
        if (args.replace !== false) {
            for (var r = anims.numProperties; r >= 1; r--) {
                if (anims.property(r).name === name) { anims.property(r).remove(); replaced = true; }
            }
        }
        var anim = anims.addProperty("ADBE Text Animator");
        anim.name = name;
        animIndex = anim.propertyIndex;
        function ANIM() { return layer.property("ADBE Text Properties").property("ADBE Text Animators").property(animIndex); }

        var set = {};
        for (var i = 0; i < keys.length; i++) {
            k = keys[i];
            var v = P[k];
            ANIM().property("ADBE Text Animator Properties").addProperty(propMap[k]);
            var prop = ANIM().property("ADBE Text Animator Properties").property(propMap[k]);
            if (k === "scale") { v = (v instanceof Array) ? [v[0], v[1], v.length > 2 ? v[2] : 100] : [v, v, 100]; }
            else if (k === "position" || k === "anchorPoint") { if (!(v instanceof Array) || v.length < 2) { throw new Error(k + " must be [x, y] or [x, y, z]"); } v = [v[0], v[1], v.length > 2 ? v[2] : 0]; }
            else if (k === "blur") { v = (v instanceof Array) ? v : [v, v]; }
            else if (k === "fillColor" || k === "strokeColor") { if (!(v instanceof Array) || v.length < 3) { throw new Error(k + " must be [r, g, b] in 0-1"); } v = [v[0], v[1], v[2]]; }
            prop.setValue(v);
            set[k] = P[k];
        }

        var sels = ANIM().property("ADBE Text Selectors");
        var info = { type: selType, basedOn: args.basedOn || "characters" };
        if (selType === "expression") {
            sels.addProperty("ADBE Text Expressible Selector");
            var es = ANIM().property("ADBE Text Selectors").property(1);
            es.property("ADBE Text Range Type2").setValue(basedOn);
            es.property("ADBE Text Expressible Amount").expression = args.amountExpression;
            var exErr = "";
            try { es.property("ADBE Text Expressible Amount").valueAtTime(comp.time, false); } catch (eEx) { exErr = eEx.toString(); }
            if (!exErr) { try { exErr = es.property("ADBE Text Expressible Amount").expressionError || ""; } catch (eEe) {} }
            if (exErr) { throw new Error("The amount expression has an error: " + exErr); }
            info.amountExpression = args.amountExpression;
        } else {
            sels.addProperty("ADBE Text Selector");
            var sel = ANIM().property("ADBE Text Selectors").property(1);
            var adv = sel.property("ADBE Text Range Advanced");
            adv.property("ADBE Text Range Units").setValue(1);   // percentage
            adv.property("ADBE Text Range Type2").setValue(basedOn);
            if (A) {
                var dir = A.direction || "in", order = A.order || "forward";
                var soft = Math.max(0, Math.min(100, A.softness || 0));
                var t0 = (A.startTime !== undefined && A.startTime !== null) ? A.startTime : comp.time, t1 = t0 + A.duration;
                var shape, from, to;
                // Shapes: 1 square, 2 ramp up, 3 ramp down. Ramps keep characters past the range fully
                // selected (ramp up) or unselected (ramp down), so moving the range with Offset sweeps them.
                var back = (order === "backward");
                if (soft === 0) {
                    shape = 1;
                    if (dir === "in") { from = 0; to = back ? -100 : 100; } else { from = back ? 100 : -100; to = 0; }
                } else {
                    var upFirst = (dir === "in") !== back;     // in-forward and out-backward use ramp up
                    shape = upFirst ? 2 : 3;
                    var a1 = -soft, a2 = 100;
                    if (dir === "in") { from = back ? a2 : a1; to = back ? a1 : a2; } else { from = back ? a2 : a1; to = back ? a1 : a2; }
                }
                sel.property("ADBE Text Percent Start").setValue(0);
                sel.property("ADBE Text Percent End").setValue(soft === 0 ? 100 : soft);
                adv.property("ADBE Text Range Shape").setValue(shape);
                if (order === "random") {
                    adv.property("ADBE Text Randomize Order").setValue(1);
                    if (A.randomSeed !== undefined) { adv.property("ADBE Text Random Seed").setValue(A.randomSeed); }
                }
                var off = sel.property("ADBE Text Percent Offset");
                off.setValueAtTime(t0, from);
                off.setValueAtTime(t1, to);
                var ease = A.ease || "linear";
                if (ease !== "linear") {
                    var lin = new KeyframeEase(0, 0.1), slow = new KeyframeEase(0, 75);
                    var outE = (ease === "easeOut" || ease === "easeInOut") ? slow : lin;   // slows into the end
                    var inE = (ease === "easeIn" || ease === "easeInOut") ? slow : lin;     // starts slowly
                    off.setInterpolationTypeAtKey(1, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);
                    off.setInterpolationTypeAtKey(2, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);
                    off.setTemporalEaseAtKey(1, [inE], [inE]);
                    off.setTemporalEaseAtKey(2, [outE], [outE]);
                }
                info.animation = { direction: dir, order: order, softness: soft, startTime: mcpRound(t0), endTime: mcpRound(t1), ease: ease,
                                   offsetKeys: [from, to], shape: ["", "square", "ramp up", "ramp down"][shape] };
            }
        }

        if (args.anchorGrouping || args.groupingAlignment) {
            var more = layer.property("ADBE Text Properties").property("ADBE Text More Options");
            var gmap = { character: 1, word: 2, line: 3, all: 4 };
            if (args.anchorGrouping) {
                if (!gmap[args.anchorGrouping]) { throw new Error("anchorGrouping must be character, word, line or all"); }
                more.property("ADBE Text Anchor Point Option").setValue(gmap[args.anchorGrouping]);
            }
            if (args.groupingAlignment) { more.property("ADBE Text Anchor Point Align").setValue(args.groupingAlignment); }
        }

        var all = [];
        anims = layer.property("ADBE Text Properties").property("ADBE Text Animators");
        for (i = 1; i <= anims.numProperties; i++) { all.push(anims.property(i).name); }
        return JSON.stringify({
            status: "success",
            message: (replaced ? "Replaced" : "Added") + " text animator '" + name + "' on '" + layer.name + "'",
            composition: comp.name,
            layer: { index: layer.index, name: layer.name },
            animator: { name: name, index: animIndex, properties: set, selector: info },
            animatorsOnLayer: all
        }, null, 2);
    } catch (error) {
        // Do not leave a half-built animator behind
        if (animIndex) { try { layer.property("ADBE Text Properties").property("ADBE Text Animators").property(animIndex).remove(); } catch (eRm) {} }
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// --- addHandwriting: draw pen strokes prepared by the server, one shape layer per line ---
// Each line: a group with one path per stroke (in pen order), round stroke, and Trim Paths set to
// Individually whose End is keyframed at the start and end of every stroke, so the strokes are
// written one after another. args: comp target, lines [{name, strokes: [{v, i, o, t0, t1}]}],
// position [x, y] (top-left of the text block), color, strokeWidth, layerName, opacity
function addHandwriting(args) {
    var undoOpen = false;
    try {
        var comp = mcpFindComp(args);
        if (!args.lines || !args.lines.length) { throw new Error("No lines to write"); }
        // Without a position the text block is centred in the comp
        var pos = args.position || [(comp.width - (args.blockWidth || 0)) / 2, (comp.height - (args.blockHeight || 0)) / 2];
        var color = args.color || [0.1, 0.12, 0.2];
        var width = args.strokeWidth || 4;
        var base = args.layerName || "Handwriting";
        app.beginUndoGroup("MCP Handwriting");
        undoOpen = true;
        var made = [], totalStrokes = 0, firstT = Infinity, lastT = 0;
        for (var li = 0; li < args.lines.length; li++) {
            var L = args.lines[li];
            if (!L.strokes || !L.strokes.length) { continue; }
            var layer = comp.layers.addShape();
            layer.name = base + " " + (li + 1) + (L.name ? ": " + L.name.substring(0, 40) : "");
            layer.property("ADBE Transform Group").property("ADBE Anchor Point").setValue([0, 0]);
            layer.property("ADBE Transform Group").property("ADBE Position").setValue([pos[0], pos[1]]);
            var root = layer.property("ADBE Root Vectors Group");
            root.addProperty("ADBE Vector Group");
            var gIndex = root.numProperties;
            function contents() { return layer.property("ADBE Root Vectors Group").property(gIndex).property("ADBE Vectors Group"); }
            layer.property("ADBE Root Vectors Group").property(gIndex).name = "Pen";
            var N = L.strokes.length;
            for (var k = 0; k < N; k++) {
                var st = L.strokes[k];
                var sh = new Shape();
                sh.vertices = st.v; sh.inTangents = st.i; sh.outTangents = st.o; sh.closed = false;
                contents().addProperty("ADBE Vector Shape - Group");
                var pp = contents().property(contents().numProperties);
                pp.name = (k + 1) + " " + (st.ch || "");
                pp.property("ADBE Vector Shape").setValue(sh);
            }
            contents().addProperty("ADBE Vector Filter - Trim");
            var trimIndex = contents().numProperties;
            contents().addProperty("ADBE Vector Graphic - Stroke");
            var stroke = contents().property(contents().numProperties);
            stroke.property("ADBE Vector Stroke Color").setValue(color);
            stroke.property("ADBE Vector Stroke Width").setValue(width);
            stroke.property("ADBE Vector Stroke Line Cap").setValue(2);    // round
            stroke.property("ADBE Vector Stroke Line Join").setValue(2);   // round
            var trim = contents().property(trimIndex);
            trim.property("ADBE Vector Trim Type").setValue(2);            // trim multiple shapes individually
            // Trim Paths (Individually) measures End along the total length of all paths, so End reaches
            // 100 * (length written so far) / (total length) when each stroke ends; held while the pen is lifted
            var lens = [], total = 0;
            for (k = 0; k < N; k++) { lens.push(Math.max(0, L.strokes[k].len || 0)); total += lens[k]; }
            if (!(total > 0)) { for (k = 0; k < N; k++) { lens[k] = 1; } total = N; }
            var times = [], values = [], done = 0;
            for (k = 0; k < N; k++) {
                var t0 = L.strokes[k].t0, t1 = L.strokes[k].t1;
                if (!times.length || t0 > times[times.length - 1] + 0.0005) { times.push(t0); values.push(100 * done / total); }
                done += lens[k];
                times.push(Math.max(t1, times[times.length - 1] + 0.001)); values.push(k === N - 1 ? 100 : 100 * done / total);
                firstT = Math.min(firstT, t0); lastT = Math.max(lastT, t1);
            }
            var endProp = contents().property(trimIndex).property("ADBE Vector Trim End");
            endProp.setValuesAtTimes(times, values);
            for (k = 1; k <= endProp.numKeys; k++) {
                endProp.setInterpolationTypeAtKey(k, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);
            }
            if (args.opacity !== undefined) { layer.property("ADBE Transform Group").property("ADBE Opacity").setValue(args.opacity); }
            totalStrokes += N;
            made.push({ layer: layer, name: layer.name, strokes: N, start: mcpRound(L.strokes[0].t0), end: mcpRound(L.strokes[N - 1].t1) });
        }
        for (var m = 0; m < made.length; m++) { made[m].index = made[m].layer.index; delete made[m].layer; }
        var warnings = [];
        if (args.blockWidth !== undefined) {
            var bw = args.blockWidth, bh = args.blockHeight || 0;
            if (pos[0] < 0 || pos[1] < 0 || pos[0] + bw > comp.width || pos[1] + bh > comp.height) {
                warnings.push("The text block (" + Math.round(bw) + " x " + Math.round(bh) + " px at " + Math.round(pos[0]) + ", " + Math.round(pos[1]) + ") goes outside the comp (" + comp.width + " x " + comp.height + "); use a smaller size or more lines");
            }
        }
        if (lastT > comp.duration) { warnings.push("The writing ends at " + mcpRound(lastT) + " s, after the comp ends (" + mcpRound(comp.duration) + " s)"); }
        return JSON.stringify({
            status: "success",
            message: "Wrote " + made.length + " line(s), " + totalStrokes + " pen strokes, from " + mcpRound(firstT) + " to " + mcpRound(lastT) + " s",
            composition: comp.name,
            layers: made,
            warnings: warnings
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// --- addHandwritingOutline: write text in any installed font by drawing the letter outlines ---
// A text layer is converted with Create Shapes from Text. The upper layer ("Outline") draws all outlines
// with one Trim Paths (Individually) whose End runs 0 -> 100 at constant pen speed; the lower layer
// ("Fill") fades each letter in when the outline has finished it.
function mcpBezierLength(shape) {
    var v = shape.vertices, ti = shape.inTangents, to = shape.outTangents, n = v.length, len = 0;
    var segs = shape.closed ? n : n - 1;
    for (var i = 0; i < segs; i++) {
        var j = (i + 1) % n;
        var p0 = v[i], p3 = v[j];
        var p1 = [p0[0] + to[i][0], p0[1] + to[i][1]], p2 = [p3[0] + ti[j][0], p3[1] + ti[j][1]];
        var prev = p0;
        for (var k = 1; k <= 16; k++) {
            var u = k / 16, w = 1 - u;
            var q = [w * w * w * p0[0] + 3 * w * w * u * p1[0] + 3 * w * u * u * p2[0] + u * u * u * p3[0],
                     w * w * w * p0[1] + 3 * w * w * u * p1[1] + 3 * w * u * u * p2[1] + u * u * u * p3[1]];
            len += Math.sqrt((q[0] - prev[0]) * (q[0] - prev[0]) + (q[1] - prev[1]) * (q[1] - prev[1]));
            prev = q;
        }
    }
    return len;
}

// Sum of path lengths inside a shape group (nested groups included)
function mcpGroupPathLength(group) {
    var total = 0, contents = group.property("ADBE Vectors Group");
    if (!contents) { return 0; }
    for (var i = 1; i <= contents.numProperties; i++) {
        var p = contents.property(i);
        if (p.matchName === "ADBE Vector Shape - Group") { total += mcpBezierLength(p.property("ADBE Vector Shape").value); }
        else if (p.matchName === "ADBE Vector Group") { total += mcpGroupPathLength(p); }
    }
    return total;
}

// Remove the paint and merge items of a shape group (nested too), keeping only the paths
function mcpStripGroup(group, keep) {
    var contents = group.property("ADBE Vectors Group");
    if (!contents) { return; }
    for (var i = contents.numProperties; i >= 1; i--) {
        var p = contents.property(i);
        if (p.matchName === "ADBE Vector Group") { mcpStripGroup(p, keep); }
        else if (p.matchName !== "ADBE Vector Shape - Group" && p.matchName !== keep) { p.remove(); }
    }
}

function addHandwritingOutline(args) {
    var undoOpen = false;
    try {
        var comp = mcpFindComp(args);
        if (!args.text) { throw new Error("No text"); }
        var size = args.fontSize || 100;
        var start = args.startTime || 0;
        var base = args.layerName || "Handwriting";
        var outlineColor = args.color || [0.1, 0.12, 0.2];
        var fillColor = args.fillColor || outlineColor;
        if (args.fontName && app.fonts && app.fonts.getFontsByPostScriptName) {
            var found = app.fonts.getFontsByPostScriptName(args.fontName), real = false;
            for (var ff = 0; found && ff < found.length; ff++) { if (!found[ff].isSubstitute) { real = true; } }
            if (!real) { throw new Error("Font '" + args.fontName + "' is not installed. Use the PostScript name from list-fonts (e.g. 'SnellRoundhand-Bold')."); }
        }
        app.beginUndoGroup("MCP Handwriting Outline");
        undoOpen = true;

        var textLayer = comp.layers.addText(args.text.replace(/\r\n?|\n/g, "\r"));
        var docProp = textLayer.property("ADBE Text Properties").property("ADBE Text Document");
        var td = docProp.value;
        td.resetCharStyle();
        if (args.fontName) { td.font = args.fontName; }
        td.fontSize = size;
        td.applyFill = true;
        td.fillColor = fillColor;
        td.applyStroke = false;
        if (args.tracking !== undefined) { td.tracking = args.tracking; }
        if (args.leading !== undefined) { td.autoLeading = false; td.leading = args.leading; }
        td.justification = args.align === "center" ? ParagraphJustification.CENTER_JUSTIFY :
            args.align === "right" ? ParagraphJustification.RIGHT_JUSTIFY : ParagraphJustification.LEFT_JUSTIFY;
        docProp.setValue(td);
        var usedFont = docProp.value.font;
        if (args.fontName && usedFont !== args.fontName) {
            textLayer.remove();
            throw new Error("Font '" + args.fontName + "' was not found (After Effects used '" + usedFont + "'). Use the PostScript name from list-fonts.");
        }
        // Place the text block: top-left at position, or centred in the comp
        var r = textLayer.sourceRectAtTime(0, false);
        var tl = args.position || [(comp.width - r.width) / 2, (comp.height - r.height) / 2];
        textLayer.property("ADBE Transform Group").property("ADBE Position").setValue([tl[0] - r.left, tl[1] - r.top]);

        // Convert to shapes (needs the comp active and only the text layer selected)
        var cmd = app.findMenuCommandId("Create Shapes from Text");
        if (!cmd) { textLayer.remove(); throw new Error("The 'Create Shapes from Text' command was not found in this After Effects"); }
        comp.openInViewer();
        var sel = comp.selectedLayers;
        for (var s = 0; s < sel.length; s++) { sel[s].selected = false; }
        textLayer.selected = true;
        var before = comp.numLayers;
        app.executeCommand(cmd);
        if (comp.numLayers !== before + 1) { textLayer.remove(); throw new Error("Create Shapes from Text did not make a shape layer"); }
        var fillLayer = comp.layer(textLayer.index - 1);
        textLayer.remove();
        fillLayer.selected = false;

        // Path lengths per letter, in pen order
        var root = fillLayer.property("ADBE Root Vectors Group");
        var letters = [], total = 0;
        for (var g = 1; g <= root.numProperties; g++) {
            var grp = root.property(g);
            if (grp.matchName !== "ADBE Vector Group") { continue; }
            var L = mcpGroupPathLength(grp);
            letters.push({ index: g, name: grp.name, len: L });
            total += L;
        }
        if (!(total > 0)) { fillLayer.remove(); throw new Error("The text produced no outlines"); }
        var duration = args.duration || total / (args.speed || size * 12);
        var end = start + duration;

        var outlineLayer = fillLayer.duplicate();   // the copy goes above
        outlineLayer.name = base + " Outline";
        fillLayer.name = base + " Fill";

        // Outline layer: only the paths, then one Trim Paths and one Stroke for all letters
        var oroot = outlineLayer.property("ADBE Root Vectors Group");
        for (g = oroot.numProperties; g >= 1; g--) {
            var og = oroot.property(g);
            if (og.matchName === "ADBE Vector Group") { mcpStripGroup(og, null); } else { og.remove(); }
        }
        oroot.addProperty("ADBE Vector Filter - Trim");
        var trimIndex = oroot.numProperties;
        oroot.addProperty("ADBE Vector Graphic - Stroke");
        var st = oroot.property(oroot.numProperties);
        st.property("ADBE Vector Stroke Color").setValue(outlineColor);
        st.property("ADBE Vector Stroke Width").setValue(args.strokeWidth || Math.max(1, size * 0.02));
        st.property("ADBE Vector Stroke Line Cap").setValue(2);
        st.property("ADBE Vector Stroke Line Join").setValue(2);
        var trim = outlineLayer.property("ADBE Root Vectors Group").property(trimIndex);
        trim.property("ADBE Vector Trim Type").setValue(2);
        var endProp = trim.property("ADBE Vector Trim End");
        endProp.setValuesAtTimes([start, end], [0, 100]);
        for (var k = 1; k <= endProp.numKeys; k++) { endProp.setInterpolationTypeAtKey(k, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR); }

        // Fill layer: each letter appears when its outline is finished
        var fade = args.fillFade !== undefined ? args.fillFade : 0.25;
        var froot = fillLayer.property("ADBE Root Vectors Group");
        var done = 0, fillTimes = [];
        for (var li = 0; li < letters.length; li++) {
            var fg = froot.property(letters[li].index);
            done += letters[li].len;
            var tDone = start + duration * done / total;
            fillTimes.push(mcpRound(tDone));
            var fc = fg.property("ADBE Vectors Group");
            for (var q = fc.numProperties; q >= 1; q--) {
                var item = fc.property(q);
                if (item.matchName === "ADBE Vector Graphic - Stroke") { item.remove(); continue; }
                if (item.matchName === "ADBE Vector Graphic - Fill") {
                    item.property("ADBE Vector Fill Color").setValue(fillColor);
                    var op = item.property("ADBE Vector Fill Opacity");
                    if (fade > 0) { op.setValuesAtTimes([tDone, tDone + fade], [0, 100]); }
                    else { op.setValuesAtTimes([tDone, tDone + 0.001], [0, 100]); op.setInterpolationTypeAtKey(1, KeyframeInterpolationType.HOLD, KeyframeInterpolationType.HOLD); }
                }
            }
        }
        var made = [{ index: outlineLayer.index, name: outlineLayer.name }];
        if (args.fill === false) { fillLayer.remove(); } else { made.push({ index: fillLayer.index, name: fillLayer.name }); }
        if (args.opacity !== undefined) {
            for (var m = 0; m < made.length; m++) { comp.layer(made[m].index).property("ADBE Transform Group").property("ADBE Opacity").setValue(args.opacity); }
        }
        var warnings = [];
        var lastT = end + (args.fill === false ? 0 : fade);
        if (lastT > comp.duration) { warnings.push("The writing ends at " + mcpRound(lastT) + " s, after the comp ends (" + mcpRound(comp.duration) + " s)"); }
        if (tl[0] < 0 || tl[1] < 0 || tl[0] + r.width > comp.width || tl[1] + r.height > comp.height) {
            warnings.push("The text block (" + Math.round(r.width) + " x " + Math.round(r.height) + " px) goes outside the comp (" + comp.width + " x " + comp.height + ")");
        }
        return JSON.stringify({
            status: "success",
            message: "Wrote '" + args.text.replace(/\r\n?|\n/g, " / ") + "' in " + usedFont + " from " + mcpRound(start) + " to " + mcpRound(end) + " s (" + letters.length + " letters)",
            composition: comp.name,
            font: usedFont,
            layers: made,
            start: mcpRound(start),
            end: mcpRound(end),
            letterDoneTimes: fillTimes,
            block: { left: Math.round(tl[0]), top: Math.round(tl[1]), width: Math.round(r.width), height: Math.round(r.height) },
            warnings: warnings
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    } finally {
        if (undoOpen) { app.endUndoGroup(); }
    }
}

// ===================== End added features =====================

// Dispatch a command name to its function (used by executeCommand and batchCommands)
function dispatchCommand(command, args) {
    mcpLayerWarnings = [];
    var result = mcpDispatchRaw(command, args);
    // batchCommands attaches warnings to each step itself
    if (command !== "batchCommands") {
        if (typeof result !== "string") { result = JSON.stringify(result); }
        result = mcpAddWarnings(result, mcpTakeLayerWarnings());
    }
    return result;
}

function mcpDispatchRaw(command, args) {
    var result = "";
    switch (command) {
        case "getProjectInfo":
            result = getProjectInfo();
            break;
        case "runExtendScript":
            result = runExtendScript(args);
            break;
        case "importFootage":
            result = importFootage(args);
            break;
        case "replaceFootage":
            result = replaceFootage(args);
            break;
        case "replaceLayerSource":
            result = replaceLayerSource(args);
            break;
        case "addItemToComp":
            result = addItemToComp(args);
            break;
        case "duplicateComposition":
            result = duplicateComposition(args);
            break;
        case "addHandwritingOutline":
            result = addHandwritingOutline(args);
            break;
        case "addHandwriting":
            result = addHandwriting(args);
            break;
        case "addTextAnimator":
            result = addTextAnimator(args);
            break;
        case "setKeyframes":
            result = setKeyframes(args);
            break;
        case "moveLayer":
            result = moveLayer(args);
            break;
        case "createNull":
            result = createNull(args);
            break;
        case "trimPaths":
            result = trimPaths(args);
            break;
        case "createPathLayer":
            result = createPathLayer(args);
            break;
        case "addMask":
            result = addMask(args);
            break;
        case "getMasks":
            result = getMasks(args);
            break;
        case "trackPrepare":
            result = trackPrepare(args);
            break;
        case "trackApply":
            result = trackApply(args);
            break;
        case "listCompositions":
            result = listCompositions();
            break;
        case "getLayerInfo":
            result = getLayerInfo(args);
            break;
        case "createComposition":
            logToPanel("Calling createComposition function...");
            result = createComposition(args);
            logToPanel("Returned from createComposition.");
            break;
        case "createTextLayer":
            logToPanel("Calling createTextLayer function...");
            result = createTextLayer(args);
            logToPanel("Returned from createTextLayer.");
            break;
        case "createShapeLayer":
            logToPanel("Calling createShapeLayer function...");
            result = createShapeLayer(args);
            logToPanel("Returned from createShapeLayer. Result type: " + typeof result);
            break;
        case "createSolidLayer":
            logToPanel("Calling createSolidLayer function...");
            result = createSolidLayer(args);
            logToPanel("Returned from createSolidLayer.");
            break;
        case "setLayerProperties":
            logToPanel("Calling setLayerProperties function...");
            result = setLayerProperties(args);
            logToPanel("Returned from setLayerProperties.");
            break;
        case "setLayerKeyframe":
            logToPanel("Calling setLayerKeyframe function...");
            result = setLayerKeyframe(args);
            logToPanel("Returned from setLayerKeyframe.");
            break;
        case "setLayerExpression":
            logToPanel("Calling setLayerExpression function...");
            result = setLayerExpression(args);
            logToPanel("Returned from setLayerExpression.");
            break;
        case "applyEffect":
            logToPanel("Calling applyEffect function...");
            result = applyEffect(args);
            logToPanel("Returned from applyEffect.");
            break;
        case "applyEffectTemplate":
            logToPanel("Calling applyEffectTemplate function...");
            result = applyEffectTemplate(args);
            logToPanel("Returned from applyEffectTemplate.");
            break;
        case "bridgeTestEffects":
            logToPanel("Calling bridgeTestEffects function...");
            result = bridgeTestEffects(args);
            logToPanel("Returned from bridgeTestEffects.");
            break;
        case "createCamera":
            logToPanel("Calling createCamera function...");
            result = createCamera(args);
            logToPanel("Returned from createCamera.");
            break;
        case "batchSetLayerProperties":
            logToPanel("Calling batchSetLayerProperties function...");
            result = batchSetLayerProperties(args);
            logToPanel("Returned from batchSetLayerProperties.");
            break;
        case "setCompositionProperties":
            logToPanel("Calling setCompositionProperties function...");
            result = setCompositionProperties(args);
            logToPanel("Returned from setCompositionProperties.");
            break;
        case "duplicateLayer":
            logToPanel("Calling duplicateLayer function...");
            result = duplicateLayer(args);
            logToPanel("Returned from duplicateLayer.");
            break;
        case "deleteLayer":
            logToPanel("Calling deleteLayer function...");
            result = deleteLayer(args);
            logToPanel("Returned from deleteLayer.");
            break;
        case "setLayerMask":
            logToPanel("Calling setLayerMask function...");
            result = setLayerMask(args);
            logToPanel("Returned from setLayerMask.");
            break;
        case "deleteEffect":
            result = deleteEffect(args);
            break;
        case "listEffects":
            result = listEffects(args);
            break;
        case "setKeyframeEase":
            result = setKeyframeEase(args);
            break;
        case "addToRenderQueue":
            result = addToRenderQueue(args);
            break;
        case "saveProject":
            result = saveProject(args);
            break;
        case "batchCommands":
            result = batchCommands(args);
            break;
        case "exportFrame":
            result = exportFrame(args);
            break;
        case "setTextStyle":
            result = setTextStyle(args);
            break;
        case "listFonts":
            result = listFonts(args);
            break;
        case "setTrackMatte":
            result = setTrackMatte(args);
            break;
        case "setBlendingMode":
            result = setBlendingMode(args);
            break;
        case "precomposeLayers":
            result = precomposeLayers(args);
            break;
        case "setParent":
            result = setParent(args);
            break;
        case "addMarker":
            result = addMarker(args);
            break;
        case "listMarkers":
            result = listMarkers(args);
            break;
        case "deleteMarker":
            result = deleteMarker(args);
            break;
        case "addExpressionControl":
            result = addExpressionControl(args);
            break;
        case "replaceText":
            result = replaceText(args);
            break;
        case "measureLayers":
            result = measureLayers(args);
            break;
        case "deleteProjectItems":
            result = deleteProjectItems(args);
            break;
        case "exportContactSheet":
            result = exportContactSheet(args);
            break;
        case "renderPrecheck":
            result = renderPrecheck(args);
            break;
        case "listRenderTemplates":
            result = listRenderTemplates(args);
            break;
        case "inspectLayers":
            result = inspectLayers(args);
            break;
        case "setExpression":
            result = setExpression(args);
            break;
        default:
            result = JSON.stringify({ error: "Unknown command: " + command });
    }
    return result;
}

// Execute command
function executeCommand(command, args) {
    var result = "";

    logToPanel("Executing command: " + command);
    mcpSetStatus("Running: " + command);

    try {
        logToPanel("Attempting to execute: " + command); // Log before switch
        // Use a switch statement for clarity
        result = dispatchCommand(command, args);
        logToPanel("Execution finished for: " + command); // Log after switch
        
        // Save the result (ensure result is always a string)
        logToPanel("Preparing to write result file...");
        var resultString = (typeof result === 'string') ? result : JSON.stringify(result);
        
        // Try to parse the result as JSON to add a timestamp
        try {
            var resultObj = JSON.parse(resultString);
            // Add a timestamp to help identify if we're getting fresh results
            resultObj._responseTimestamp = new Date().toString(); // toISOString is not available in ExtendScript
            resultObj._commandExecuted = command;
            if (mcpCurrentCommandId) { resultObj._commandId = mcpCurrentCommandId; }
            resultString = JSON.stringify(resultObj, null, 2);
            logToPanel("Added timestamp to result JSON for tracking freshness.");
        } catch (parseError) {
            // If it's not valid JSON, append the timestamp as a comment
            logToPanel("Could not parse result as JSON to add timestamp: " + parseError.toString());
            // We'll still continue with the original string
        }
        
        // Mark the command completed BEFORE writing the result: the server sends the next command as
        // soon as it sees the result, and a status update written after that would overwrite it.
        updateCommandStatus("completed");

        var resultFile = new File(getResultFilePath());
        resultFile.encoding = "UTF-8"; // Ensure UTF-8 encoding
        logToPanel("Opening result file for writing...");
        var opened = resultFile.open("w");
        if (!opened) {
            logToPanel("ERROR: Failed to open result file for writing: " + resultFile.fsName);
            throw new Error("Failed to open result file for writing.");
        }
        logToPanel("Writing to result file...");
        var written = resultFile.write(resultString);
        if (!written) {
             logToPanel("ERROR: Failed to write to result file (write returned false): " + resultFile.fsName);
             // Still try to close, but log the error
        }
        logToPanel("Closing result file...");
        var closed = resultFile.close();
         if (!closed) {
             logToPanel("ERROR: Failed to close result file: " + resultFile.fsName);
             // Continue, but log the error
        }
        logToPanel("Result file write process complete.");
        
        logToPanel("Command completed successfully: " + command); // Changed log message
        mcpSetStatus("Command completed: " + command);
        

        
    } catch (error) {
        var errorMsg = "ERROR in executeCommand for '" + command + "': " + error.toString() + (error.line ? " (line: " + error.line + ")" : "");
        logToPanel(errorMsg); // Log detailed error
        mcpSetStatus("Error: " + error.toString());
        
        // Write detailed error to result file
        try {
            updateCommandStatus("error");
            logToPanel("Attempting to write ERROR to result file...");
            var errorResult = JSON.stringify({ 
                status: "error", 
                _commandId: mcpCurrentCommandId || undefined,
                _commandExecuted: command,
                command: command,
                message: error.toString(),
                line: error.line,
                fileName: error.fileName
            });
            var errorFile = new File(getResultFilePath());
            errorFile.encoding = "UTF-8";
            if (errorFile.open("w")) {
                errorFile.write(errorResult);
                errorFile.close();
                logToPanel("Successfully wrote ERROR to result file.");
            } else {
                 logToPanel("CRITICAL ERROR: Failed to open result file to write error!");
            }
        } catch (writeError) {
             logToPanel("CRITICAL ERROR: Failed to write error to result file: " + writeError.toString());
        }
        

    }
}

// Update command file status
function updateCommandStatus(status) {
    try {
        var commandFile = new File(getCommandFilePath());
        if (commandFile.exists) {
            commandFile.open("r");
            var content = commandFile.read();
            commandFile.close();
            
            if (content) {
                var commandData = JSON.parse(content);
                // Only touch the command this panel is running: the server may already have written
                // the next one
                var fileId = commandData.id || commandData.timestamp;
                if (mcpCurrentCommandId && fileId !== mcpCurrentCommandId) {
                    logToPanel("Status not updated: the command file already holds a newer command.");
                    return;
                }
                commandData.status = status;
                
                commandFile.open("w");
                commandFile.write(JSON.stringify(commandData, null, 2));
                commandFile.close();
            }
        }
    } catch (e) {
        logToPanel("Error updating command status: " + e.toString());
    }
}

// Update the status line; the panel may be closed (timer still running) and a docked Panel has no update()
function mcpSetStatus(message) {
    try { statusText.text = message; } catch (e) {}
    try { if (typeof panel.update === "function") { panel.update(); } } catch (e2) {}
}

// Log message to panel
function logToPanel(message) {
    // The panel may have been closed while the timer keeps running
    try {
        var timestamp = new Date().toLocaleTimeString();
        var t = timestamp + ": " + message + "\n" + logText.text;
        logText.text = t.length > 20000 ? t.substring(0, 20000) : t;
    } catch (e) {}
}

// Heartbeat: written on every timer tick so the server can tell a stopped timer from a busy one
var MCP_BRIDGE_VERSION = 2;
// Replaced by stamp-panel.js at build time with a hash of this file, so the server can tell when an old copy is running
var MCP_PANEL_BUILD = "@@PANEL_BUILD@@";
var mcpLastHeartbeatWrite = 0;
function getHeartbeatFilePath() {
    return new File(getCommandFilePath()).parent.fsName + "/ae_mcp_heartbeat.json";
}
// The heartbeat is written at most every MCP_HEARTBEAT_MS (and always when the state changes)
var MCP_HEARTBEAT_MS = 2000;
var mcpLastHeartbeatState = "";
function mcpWriteHeartbeat(state, force) {
    try {
        var autoRun = true;
        try { autoRun = autoRunCheckbox.value; } catch (eUi) {}
        var panelOpen = true;
        try { panelOpen = panel.visible !== false; } catch (eVis) { panelOpen = false; }
        if (!panelOpen && state !== "running") { state = "panelClosed"; }
        if (!force && state === mcpLastHeartbeatState && new Date().getTime() - mcpLastHeartbeatWrite < MCP_HEARTBEAT_MS) { return; }
        var f = new File(getHeartbeatFilePath());
        f.encoding = "UTF-8";
        if (f.open("w")) {
            f.write(JSON.stringify({ time: new Date().getTime(), state: state, autoRun: autoRun, panelOpen: panelOpen, version: MCP_BRIDGE_VERSION, build: MCP_PANEL_BUILD, interval: checkInterval }));
            f.close();
        }
        mcpLastHeartbeatWrite = new Date().getTime();
        mcpLastHeartbeatState = state;
    } catch (e) {}
}

// What the timer was doing last, kept in memory only (nothing is written per tick). The server reads it through
// aeMcpBridge.diag() before it restarts a stopped timer; a timer that comes back by itself logs the pause.
var MCP_GAP_MS = 10000;
var mcpDiag = { startedAt: 0, starts: 0, ticks: 0, lastTick: 0, lastEnd: 0, phase: "none", lastCommand: "", lastCommandAt: 0, lastCommandEnd: 0, lastError: "", lastErrorAt: 0 };
function mcpDiagState() {
    var d = { now: new Date().getTime(), lockedSince: mcpCheckStartedAt, interval: checkInterval };
    for (var k in mcpDiag) { if (mcpDiag.hasOwnProperty(k)) { d[k] = mcpDiag[k]; } }
    try { d.rendering = app.project.renderQueue.rendering; } catch (e1) {}
    try { d.activeItem = app.project.activeItem ? app.project.activeItem.typeName : "none"; } catch (e2) {}
    try { d.memoryMB = Math.round(app.memoryInUse / 1048576); } catch (e3) {}
    return d;
}
function mcpLogTimer(entry) {
    try {
        var f = new File(new File(getCommandFilePath()).parent.fsName + "/ae_mcp_timer.log");
        f.encoding = "UTF-8";
        if (f.open(f.exists && f.length > 200000 ? "w" : "a")) {
            f.write(JSON.stringify(entry) + "\n");
            f.close();
        }
    } catch (e) {}
}

// Lock against running two checks at once. It holds the start time instead of true/false: if a
// check is ever cut off before it can release the lock (e.g. by a script error dialog), the lock
// would otherwise stay on and the panel would silently stop taking commands. A lock older than
// MCP_STALE_LOCK_MS is treated as left over and released.
var MCP_STALE_LOCK_MS = 10 * 60 * 1000;
var mcpCheckStartedAt = 0;
// id of the command being run (from the command file), to tag its result and status updates
var mcpCurrentCommandId = null;

// Check for new commands
function checkForCommands() {
    var now = new Date().getTime();
    var quietSince = Math.max(mcpDiag.lastTick, mcpDiag.lastEnd);
    if (quietSince && now - quietSince > MCP_GAP_MS + checkInterval) {
        var gap = mcpDiagState();
        gap.event = "resumed by itself";
        gap.pausedSeconds = Math.round((now - quietSince) / 100) / 10;
        mcpLogTimer(gap);
    }
    mcpDiag.lastTick = now;
    mcpDiag.ticks++;
    if (mcpCheckStartedAt) {
        if (now - mcpCheckStartedAt < MCP_STALE_LOCK_MS) return;
        logToPanel("Released a stuck command lock (set " + Math.round((now - mcpCheckStartedAt) / 1000) + "s ago).");
        mcpCheckStartedAt = 0;
    }
    var autoRun = true;
    try { autoRun = autoRunCheckbox.value; } catch (eUi) {}
    mcpWriteHeartbeat(autoRun ? "idle" : "autoRunOff");
    if (!autoRun) return;

    mcpCheckStartedAt = now;
    mcpDiag.phase = "reading the command file";
    try {
        var commandFile = new File(getCommandFilePath());
        if (commandFile.exists) {
            commandFile.open("r");
            var content = commandFile.read();
            commandFile.close();

            if (content) {
                var commandData = (typeof JSON !== "undefined" && JSON.parse)
                    ? JSON.parse(content)
                    : eval("(" + content + ")");

                // Only execute pending commands
                if (commandData.status === "pending") {
                    mcpCurrentCommandId = commandData.id || commandData.timestamp || null;
                    mcpDiag.phase = "running a command";
                    mcpDiag.lastCommand = String(commandData.command);
                    mcpDiag.lastCommandAt = new Date().getTime();
                    mcpWriteHeartbeat("running");
                    // Update status to running
                    updateCommandStatus("running");

                    // Execute the command
                    executeCommand(commandData.command, commandData.args || {});
                    mcpDiag.lastCommandEnd = new Date().getTime();
                    mcpWriteHeartbeat("idle");
                }
            }
        }
    } catch (e) {
        mcpDiag.lastError = e.toString();
        mcpDiag.lastErrorAt = new Date().getTime();
        logToPanel("Error checking for commands: " + e.toString());
    } finally {
        mcpCheckStartedAt = 0;
        mcpDiag.phase = "idle";
        mcpDiag.lastEnd = new Date().getTime();
    }
}

// The single global: the timer calls aeMcpBridge.tick(), and the server can call
// aeMcpBridge.restart() from outside (osascript DoScriptFile) if the timer ever stops.
// Reopening the panel runs this file again: cancel the previous timer first.
function startCommandChecker() {
    var g = $.global.aeMcpBridge;
    if (g && g.taskId) {
        try { app.cancelTask(g.taskId); } catch (e) {}
    }
    // Timer from panel versions before the wrapper
    if (typeof $.global.mcpCheckerTaskId !== "undefined" && $.global.mcpCheckerTaskId) {
        try { app.cancelTask($.global.mcpCheckerTaskId); } catch (e2) {}
        $.global.mcpCheckerTaskId = 0;
    }
    mcpCheckStartedAt = 0;
    mcpDiag.startedAt = new Date().getTime();
    mcpDiag.starts++;
    mcpDiag.lastTick = mcpDiag.lastEnd = 0; // a restart is not a pause
    $.global.aeMcpBridge = {
        diag: function () { return JSON.stringify(mcpDiagState()); },
        version: MCP_BRIDGE_VERSION,
        tick: checkForCommands,
        restart: function () { startCommandChecker(); logToPanel("Command timer restarted from outside."); return "restarted"; },
        setInterval: function (ms) {
            ms = parseInt(ms, 10);
            if (!(ms >= 50 && ms <= 5000)) { return "interval must be 50-5000 ms"; }
            checkInterval = ms;
            try { app.settings.saveSetting("aeMcpBridge", "checkInterval", String(ms)); } catch (eS) {}
            startCommandChecker();
            logToPanel("Command check interval set to " + ms + " ms.");
            return "interval " + ms;
        },
        taskId: app.scheduleTask("aeMcpBridge.tick()", checkInterval, true)
    };
    mcpWriteHeartbeat("idle", true);
}

// Add manual check button
var checkButton = panel.add("button", undefined, "Check for Commands Now");
checkButton.onClick = function() {
    // Also restarts the timer, in case it stopped
    logToPanel("Manually checking for commands (timer restarted)");
    startCommandChecker();
    checkForCommands();
};

// Log startup
logToPanel("MCP Bridge Auto started");
logToPanel("Command file: " + getCommandFilePath());
statusText.text = "Ready - Auto-run is " + (autoRunCheckbox.value ? "ON" : "OFF");

// Start the command checker
startCommandChecker();

// Show the panel
if (mcpIsDocked) {
    panel.layout.layout(true);
    panel.onResizing = panel.onResize = function () { this.layout.resize(); };
} else {
    panel.center();
    panel.show();
}

})(this);
