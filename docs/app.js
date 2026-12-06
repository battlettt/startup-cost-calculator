/* startup-cost-calculator demo.
 *
 * Part 1 (Calc) is a line-for-line port of src/startup_costs/{model,
 * calculations,scenarios}.py. It performs the same floating-point
 * operations in the same order, so the demo and the CLI agree exactly; the
 * parity tests (tests/test_parity.py, run under Node) prove it on every
 * sample. Part 2 is the browser UI and only runs when a document exists.
 * No dependencies, no build step, no network calls.
 */
(function (root) {
  "use strict";

  // ------------------------------------------------------------ model.py
  var LABEL = "SYNTHETIC EXAMPLE — ILLUSTRATIVE FIGURES ONLY, NOT MARKET DATA";
  var DEFAULT_CURRENCY = "USD";
  var DEFAULT_CONTINGENCY_PCT = 10;
  var TOP_FIELDS = ["name", "label", "currency", "starting_cash", "contingency_pct",
    "one_time_costs", "monthly_costs", "revenue", "scenarios"];
  var ITEM_FIELDS = ["name", "amount", "category"];
  var REVENUE_FIELDS = ["unit_price", "variable_cost_per_unit", "monthly_units", "fixed_cost_override"];
  var SCENARIO_FIELDS = ["name", "description", "one_time_factor", "monthly_factor", "overrides", "revenue"];
  var OVERRIDE_FIELDS = ["item", "amount", "kind"];
  var LIST_FOR_KIND = { one_time: "one_time_costs", monthly: "monthly_costs" };
  var KINDS = ["one_time", "monthly"];
  var DEFAULT_SCENARIOS = [
    { name: "lean", description: "Second-hand equipment, fewer paid tools, owner does more.",
      one_time_factor: 0.8, monthly_factor: 0.85, overrides: [], revenue: null },
    { name: "standard", description: "The plan as entered.",
      one_time_factor: 1, monthly_factor: 1, overrides: [], revenue: null },
    { name: "premium", description: "New equipment, stronger branding, more paid help.",
      one_time_factor: 1.35, monthly_factor: 1.25, overrides: [], revenue: null }
  ];

  function own(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
  function isObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
  function isNumber(v) { return typeof v === "number" && isFinite(v); }
  function isText(v) { return typeof v === "string" && v.trim() !== ""; }
  function quote(s) { return JSON.stringify(s); }
  function clone(v) { return JSON.parse(JSON.stringify(v)); }

  function plainNumber(v) { return String(v); }

  function describe(v) {
    if (v === null || v === undefined) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") return plainNumber(v);
    if (typeof v === "string") return "text " + quote(v);
    if (Array.isArray(v)) return "a list";
    if (typeof v === "object") return "an object";
    return typeof v;
  }

  function present(obj, key, required) {
    if (!own(obj, key)) return false;
    return obj[key] !== null || required;
  }

  function unknown(errors, where, obj, allowed) {
    var extra = Object.keys(obj).filter(function (k) {
      return allowed.indexOf(k) < 0 && k.charAt(0) !== "_";
    }).sort();
    extra.forEach(function (k) {
      errors.push(where + ": unknown field " + quote(k) + " (allowed: " + allowed.join(", ") + ")");
    });
  }

  function number(errors, where, obj, key, required, high) {
    if (!present(obj, key, required)) {
      if (required) errors.push(where + ": missing required field " + quote(key));
      return null;
    }
    var v = obj[key];
    if (!isNumber(v)) {
      errors.push(where + ": " + quote(key) + " must be a number, got " + describe(v));
      return null;
    }
    if (high !== undefined && high !== null && (v < 0 || v > high)) {
      errors.push(where + ": " + quote(key) + " must be between 0 and " + high + " (got " + describe(v) + ")");
      return null;
    }
    if (v < 0) {
      errors.push(where + ": " + quote(key) + " must not be negative (got " + describe(v) + ")");
      return null;
    }
    return v;
  }

  function text(errors, where, obj, key, required) {
    if (!present(obj, key, required)) {
      if (required) errors.push(where + ": missing required field " + quote(key));
      return null;
    }
    var v = obj[key];
    if (!isText(v)) {
      errors.push(where + ": " + quote(key) + " must be non-empty text, got " + describe(v));
      return null;
    }
    return v.trim();
  }

  function items(errors, warnings, data, listKey) {
    if (!own(data, listKey)) {
      errors.push("input: missing required field " + quote(listKey) + " (use [] if there are none)");
      return { items: [], names: [] };
    }
    var raw = data[listKey];
    if (!Array.isArray(raw)) {
      errors.push("input: " + quote(listKey) + " must be a list, got " + describe(raw));
      return { items: [], names: [] };
    }
    if (raw.length === 0) {
      var kind = listKey === "one_time_costs" ? "one-time" : "monthly";
      warnings.push(listKey + " is empty: no " + kind + " costs will be counted. " +
        "Double-check that nothing was forgotten.");
      return { items: [], names: [] };
    }
    var out = [], names = [], seen = new Map();
    raw.forEach(function (item, i) {
      var index = i + 1;
      if (!isObject(item)) {
        errors.push(listKey + " item " + index + ': must be an object with "name", "amount" ' +
          'and "category", got ' + describe(item));
        return;
      }
      var where = listKey + " item " + index;
      if (own(item, "name") && isText(item.name)) where += " (" + quote(item.name.trim()) + ")";
      unknown(errors, where, item, ITEM_FIELDS);
      var name = text(errors, where, item, "name", true);
      var amount = number(errors, where, item, "amount", true);
      var category = text(errors, where, item, "category", true);
      if (name !== null) {
        if (seen.has(name)) {
          errors.push(where + ": duplicate name " + quote(name) + " (also item " + seen.get(name) + "); " +
            "names must be unique within " + listKey + " so scenarios can refer to them");
        } else {
          seen.set(name, index);
          names.push(name);
        }
      }
      if (name !== null && amount !== null && category !== null) {
        out.push({ name: name, amount: amount, category: category });
      }
    });
    return { items: out, names: names };
  }

  function revenueSection(errors, where, raw, partial) {
    if (!isObject(raw)) {
      errors.push(where + ": must be an object, got " + describe(raw));
      return null;
    }
    unknown(errors, where, raw, REVENUE_FIELDS);
    var out = {};
    REVENUE_FIELDS.forEach(function (key) {
      var required = !partial && (key === "unit_price" || key === "variable_cost_per_unit");
      var v = number(errors, where, raw, key, required);
      if (v !== null) out[key] = v;
    });
    return out;
  }

  function overridesList(errors, where, raw, names) {
    if (!Array.isArray(raw)) {
      errors.push(where + ': "overrides" must be a list, got ' + describe(raw));
      return [];
    }
    var out = [], targeted = new Map();
    raw.forEach(function (ov, i) {
      var index = i + 1;
      var ow = where + " override " + index;
      if (!isObject(ov)) {
        errors.push(ow + ': must be an object with "item" and "amount", got ' + describe(ov));
        return;
      }
      unknown(errors, ow, ov, OVERRIDE_FIELDS);
      var item = text(errors, ow, ov, "item", true);
      var amount = number(errors, ow, ov, "amount", true);
      var kind = null;
      if (present(ov, "kind", false)) {
        if (KINDS.indexOf(ov.kind) < 0) {
          errors.push(ow + ': "kind" must be "one_time" or "monthly", got ' + describe(ov.kind));
          return;
        }
        kind = ov.kind;
      }
      if (item === null) return;
      var kinds = kind !== null ? [kind] : KINDS.slice();
      var found = kinds.filter(function (k) { return names[LIST_FOR_KIND[k]].indexOf(item) >= 0; });
      if (found.length === 0) {
        var place = kind !== null ? LIST_FOR_KIND[kind] : "one_time_costs or monthly_costs";
        errors.push(ow + ": no item named " + quote(item) + " in " + place);
        return;
      }
      if (found.length > 1) {
        errors.push(ow + ": " + quote(item) + " exists in both one_time_costs and monthly_costs; " +
          'add "kind": "one_time" or "monthly"');
        return;
      }
      var key = found[0] + ":" + item;
      if (targeted.has(key)) {
        errors.push(ow + ": " + quote(item) + " is already overridden by override " + targeted.get(key));
        return;
      }
      targeted.set(key, index);
      if (amount !== null) out.push({ item: item, kind: found[0], amount: amount });
    });
    return out;
  }

  function scenarioList(errors, warnings, data, names, hasRevenue) {
    if (!present(data, "scenarios", false)) return clone(DEFAULT_SCENARIOS);
    var raw = data.scenarios;
    if (!Array.isArray(raw)) {
      errors.push('input: "scenarios" must be a list, got ' + describe(raw));
      return [];
    }
    if (raw.length === 0) {
      warnings.push("scenarios is empty: the built-in lean / standard / premium scenarios will be used.");
      return clone(DEFAULT_SCENARIOS);
    }
    var out = [], seen = new Map();
    raw.forEach(function (sc, i) {
      var index = i + 1;
      if (!isObject(sc)) {
        errors.push("scenarios item " + index + ': must be an object with at least a "name", ' +
          "got " + describe(sc));
        return;
      }
      var where = "scenarios item " + index;
      if (own(sc, "name") && isText(sc.name)) where += " (" + quote(sc.name.trim()) + ")";
      unknown(errors, where, sc, SCENARIO_FIELDS);
      var name = text(errors, where, sc, "name", true);
      if (name !== null) {
        if (seen.has(name)) {
          errors.push(where + ": duplicate scenario name " + quote(name) + " (also item " + seen.get(name) + ")");
        } else {
          seen.set(name, index);
        }
      }
      var description = text(errors, where, sc, "description", false);
      var otf = number(errors, where, sc, "one_time_factor", false);
      var mf = number(errors, where, sc, "monthly_factor", false);
      var overrides = [];
      if (present(sc, "overrides", false)) overrides = overridesList(errors, where, sc.overrides, names);
      var revenue = null;
      if (present(sc, "revenue", false)) {
        revenue = revenueSection(errors, where + " revenue", sc.revenue, true);
        if (revenue !== null && !hasRevenue) {
          ["unit_price", "variable_cost_per_unit"].forEach(function (key) {
            if (!own(sc.revenue, key)) {
              errors.push(where + " revenue: " + quote(key) + " is required here because the " +
                'input has no top-level "revenue" section');
            }
          });
        }
      }
      out.push({
        name: name !== null ? name : "scenario " + index,
        description: description !== null ? description : "",
        one_time_factor: otf !== null ? otf : 1,
        monthly_factor: mf !== null ? mf : 1,
        overrides: overrides,
        revenue: revenue
      });
    });
    return out;
  }

  function check(data) {
    var errors = [], warnings = [];
    if (!isObject(data)) {
      errors.push("input: the top level must be a JSON object, got " + describe(data));
      return { model: null, errors: errors, warnings: warnings };
    }
    unknown(errors, "input", data, TOP_FIELDS);
    var name = text(errors, "input", data, "name", true);
    var label = text(errors, "input", data, "label", false);
    var currency = text(errors, "input", data, "currency", false);
    var startingCash = number(errors, "input", data, "starting_cash", true);
    var contingency = number(errors, "input", data, "contingency_pct", false, 100);
    var ot = items(errors, warnings, data, "one_time_costs");
    var mo = items(errors, warnings, data, "monthly_costs");
    var revenue = null;
    if (present(data, "revenue", false)) {
      revenue = revenueSection(errors, "revenue", data.revenue, false);
      if (revenue !== null) {
        if (!own(revenue, "monthly_units")) revenue.monthly_units = null;
        if (!own(revenue, "fixed_cost_override")) revenue.fixed_cost_override = null;
      }
    } else {
      warnings.push('No "revenue" section: break-even will not be calculated. Add unit_price ' +
        "and variable_cost_per_unit to see it.");
    }
    var names = { one_time_costs: ot.names, monthly_costs: mo.names };
    var scenarios = scenarioList(errors, warnings, data, names, present(data, "revenue", false));
    if (errors.length) return { model: null, errors: errors, warnings: warnings };
    return {
      model: {
        name: name,
        label: label !== null ? label : "",
        currency: currency !== null ? currency : DEFAULT_CURRENCY,
        starting_cash: startingCash,
        contingency_pct: contingency !== null ? contingency : DEFAULT_CONTINGENCY_PCT,
        one_time_costs: ot.items,
        monthly_costs: mo.items,
        revenue: revenue,
        scenarios: scenarios
      },
      errors: errors,
      warnings: warnings
    };
  }

  // ----------------------------------------------------- calculations.py
  var CURRENCY_SYMBOLS = { USD: "$", CAD: "$", AUD: "$", NZD: "$", GBP: "£", EUR: "€" };

  function roundTo(value, places) {
    var factor = Math.pow(10, places);
    return Math.floor(value * factor + 0.5 + 1e-9) / factor;
  }
  function round2(value) { return roundTo(value, 2); }

  function group(digits) {
    var out = "";
    while (digits.length > 3) {
      out = "," + digits.slice(-3) + out;
      digits = digits.slice(0, -3);
    }
    return digits + out;
  }

  function formatNumber(value, decimals) {
    if (decimals === undefined) decimals = 2;
    var factor = Math.pow(10, decimals);
    var scaled = Math.floor(Math.abs(value) * factor + 0.5 + 1e-9);
    var whole = Math.floor(scaled / factor);
    var frac = scaled % factor;
    var s = group(String(whole));
    if (decimals > 0) s += "." + String(frac).padStart(decimals, "0");
    var sign = value < 0 && scaled !== 0 ? "-" : "";
    return sign + s;
  }

  function formatMoney(value, currency) {
    if (currency === undefined) currency = "USD";
    var symbol = own(CURRENCY_SYMBOLS, currency) ? CURRENCY_SYMBOLS[currency] : currency + " ";
    var s = formatNumber(value, 2);
    if (s.charAt(0) === "-") return "-" + symbol + s.slice(1);
    return symbol + s;
  }

  function formatQuantity(value) {
    if (Number.isInteger(value)) return formatNumber(value, 0);
    return formatNumber(value, 2);
  }

  function sumAmounts(list) {
    var total = 0;
    list.forEach(function (item) { total += item.amount; });
    return round2(total);
  }

  function categoryTotals(list) {
    var order = [], sums = new Map();
    list.forEach(function (item) {
      if (!sums.has(item.category)) { order.push(item.category); sums.set(item.category, 0); }
      sums.set(item.category, sums.get(item.category) + item.amount);
    });
    return order.map(function (c) { return { category: c, amount: round2(sums.get(c)) }; });
  }

  function computeRunway(startingCash, oneTimeTotal, burn, currency, net) {
    function money(v) { return formatMoney(v, currency); }
    var after = round2(startingCash - oneTimeTotal);
    var r = {
      basis: net ? "net_of_revenue" : "costs_only",
      starting_cash: startingCash,
      one_time_total: oneTimeTotal,
      monthly_burn: burn,
      cash_after_one_time: after,
      status: "",
      months: null,
      shortfall: 0,
      message: ""
    };
    if (after < 0) {
      var shortfall = round2(0 - after);
      r.status = "shortfall";
      r.shortfall = shortfall;
      r.message = "Not enough cash: the one-time costs (" + money(oneTimeTotal) + " including " +
        "contingency) are more than the starting cash (" + money(startingCash) + "). " +
        "You need at least " + money(shortfall) + " more just to open, before paying " +
        "any monthly costs.";
    } else if (burn <= 0) {
      r.status = "unlimited";
      if (burn < 0) {
        r.message = "Sales cover the monthly costs (net burn " + money(burn) + " a month), so " +
          "cash grows instead of shrinking. Runway is not limited while these " +
          "assumptions hold; " + money(after) + " is left after one-time costs.";
      } else {
        r.message = "Monthly burn is " + money(0) + ", so nothing drains cash each month. " +
          "Runway is not limited; " + money(after) + " is left after one-time costs.";
      }
    } else {
      var months = round2(after / burn);
      r.status = "finite";
      r.months = months;
      var spending = net ? "Losing " + money(burn) + " a month after sales"
        : "Spending " + money(burn) + " a month with no sales";
      r.message = "After one-time costs you have " + money(after) + " left. " + spending + ", that " +
        "lasts about " + formatNumber(months, 1) + " months.";
    }
    return r;
  }

  function computeBreakEven(revenue, recurringTotal, oneTimeTotal, currency) {
    function money(v) { return formatMoney(v, currency); }
    var r = {
      status: "no_revenue",
      unit_price: null,
      variable_cost_per_unit: null,
      fixed_costs: null,
      fixed_cost_source: null,
      contribution_margin: null,
      margin_pct: null,
      units: null,
      units_whole: null,
      revenue: null,
      monthly_units: null,
      monthly_contribution: null,
      monthly_profit: null,
      months_status: "no_volume",
      months_to_break_even: null,
      message: "No revenue assumptions were given, so break-even was not calculated. " +
        'Add a "revenue" section with unit_price and variable_cost_per_unit.',
      months_message: ""
    };
    if (revenue === null) return r;
    var price = revenue.unit_price;
    var variable = revenue.variable_cost_per_unit;
    var override = own(revenue, "fixed_cost_override") ? revenue.fixed_cost_override : null;
    var fixed;
    if (override !== null && override !== undefined) {
      fixed = round2(override);
      r.fixed_cost_source = "override";
    } else {
      fixed = recurringTotal;
      r.fixed_cost_source = "recurring_total";
    }
    var margin = round2(price - variable);
    r.unit_price = price;
    r.variable_cost_per_unit = variable;
    r.fixed_costs = fixed;
    r.contribution_margin = margin;
    if (price > 0) r.margin_pct = round2(margin / price * 100);
    if (margin <= 0) {
      r.status = "undefined";
      if (margin === 0) {
        r.message = "Break-even is undefined: each unit sells for " + money(price) + " and costs " +
          money(variable) + " to make, so every sale earns " + money(0) + " toward fixed " +
          "costs. No number of sales can cover " + money(fixed) + " a month. Raise the " +
          "price or lower the variable cost per unit.";
      } else {
        r.message = "Break-even is undefined: each unit sells for " + money(price) + " but costs " +
          money(variable) + " to make, so every sale loses " + money(0 - margin) + ". " +
          "Selling more only loses more, so no number of sales can cover " +
          money(fixed) + " a month. Raise the price or lower the variable cost per unit.";
      }
    } else {
      var units = fixed / margin;
      var whole = Math.ceil(roundTo(units, 6));
      var sales = round2(units * price);
      r.status = "ok";
      r.units = round2(units);
      r.units_whole = whole;
      r.revenue = sales;
      r.message = "Each unit earns " + money(margin) + " toward fixed costs (" +
        formatNumber(r.margin_pct, 1) + "% of the price). To cover " +
        money(fixed) + " of fixed costs a month you need " + formatNumber(whole, 0) +
        " units a month, about " + money(sales) + " in sales.";
    }
    var volume = own(revenue, "monthly_units") ? revenue.monthly_units : null;
    if (volume === null || volume === undefined) {
      r.months_message = 'Add "monthly_units" to the revenue section to estimate how many months ' +
        "it takes to earn back the one-time costs.";
      return r;
    }
    var contribution = round2(volume * margin);
    var profit = round2(contribution - fixed);
    r.monthly_units = volume;
    r.monthly_contribution = contribution;
    r.monthly_profit = profit;
    var qty = formatQuantity(volume);
    if (profit <= 0) {
      r.months_status = "never";
      var t = "At " + qty + " units a month you bring in " + money(contribution) + " toward fixed " +
        "costs of " + money(fixed) + ", a shortfall of " + money(0 - profit) + " a month. At this " +
        "volume the one-time costs (" + money(oneTimeTotal) + ") are never earned back";
      if (r.status === "ok") {
        t += "; you need about " + formatNumber(r.units_whole, 0) + " units a " +
          "month just to cover fixed costs.";
      } else {
        t += " because every sale loses money or breaks even.";
      }
      r.months_message = t;
    } else {
      var months = round2(oneTimeTotal / profit);
      r.months_status = "ok";
      r.months_to_break_even = months;
      r.months_message = "At " + qty + " units a month you make " + money(profit) + " a month after fixed " +
        "costs, which earns back the " + money(oneTimeTotal) + " one-time cost in " +
        "about " + formatNumber(months, 1) + " months.";
    }
    return r;
  }

  function copyItems(list) {
    return list.map(function (i) { return { name: i.name, amount: i.amount, category: i.category }; });
  }

  function analyze(model) {
    var currency = model.currency;
    var subtotal = sumAmounts(model.one_time_costs);
    var pct = model.contingency_pct;
    var contingency = round2(subtotal * pct / 100);
    var oneTimeTotal = round2(subtotal + contingency);
    var burn = sumAmounts(model.monthly_costs);
    var runway = computeRunway(model.starting_cash, oneTimeTotal, burn, currency, false);
    var be = computeBreakEven(model.revenue, burn, oneTimeTotal, currency);
    var withRevenue = null;
    if (be.monthly_contribution !== null) {
      var netBurn = round2(burn - be.monthly_contribution);
      withRevenue = computeRunway(model.starting_cash, oneTimeTotal, netBurn, currency, true);
    }
    return {
      name: model.name,
      label: model.label,
      currency: currency,
      starting_cash: model.starting_cash,
      one_time: {
        items: copyItems(model.one_time_costs),
        subtotal: subtotal,
        contingency_pct: pct,
        contingency_amount: contingency,
        total: oneTimeTotal,
        by_category: categoryTotals(model.one_time_costs)
      },
      monthly: {
        items: copyItems(model.monthly_costs),
        total: burn,
        by_category: categoryTotals(model.monthly_costs)
      },
      runway: runway,
      runway_with_revenue: withRevenue,
      break_even: be
    };
  }

  // -------------------------------------------------------- scenarios.py
  function hasKeys(obj) { return isObject(obj) && Object.keys(obj).length > 0; }

  function scale(list, kind, factor, overrides) {
    return list.map(function (item) {
      var key = kind + ":" + item.name;
      var amount = overrides.has(key) ? overrides.get(key) : round2(item.amount * factor);
      return { name: item.name, amount: amount, category: item.category };
    });
  }

  function applyScenario(model, scenario) {
    var overrides = new Map();
    scenario.overrides.forEach(function (o) { overrides.set(o.kind + ":" + o.item, o.amount); });
    var revenue = model.revenue;
    if (hasKeys(scenario.revenue)) {
      var merged = { monthly_units: null, fixed_cost_override: null };
      if (revenue !== null) Object.keys(revenue).forEach(function (k) { merged[k] = revenue[k]; });
      Object.keys(scenario.revenue).forEach(function (k) { merged[k] = scenario.revenue[k]; });
      revenue = merged;
    } else if (revenue !== null) {
      revenue = Object.assign({}, revenue);
    }
    return {
      name: model.name + " (" + scenario.name + ")",
      label: model.label,
      currency: model.currency,
      starting_cash: model.starting_cash,
      contingency_pct: model.contingency_pct,
      one_time_costs: scale(model.one_time_costs, "one_time", scenario.one_time_factor, overrides),
      monthly_costs: scale(model.monthly_costs, "monthly", scenario.monthly_factor, overrides),
      revenue: revenue,
      scenarios: []
    };
  }

  function joinNames(names) {
    if (names.length === 1) return names[0];
    return names.slice(0, -1).join(", ") + " and " + names[names.length - 1] + " (tie)";
  }

  function runwayText(runway, currency) {
    if (runway.status === "finite") return formatNumber(runway.months, 1) + " months";
    if (runway.status === "unlimited") return "unlimited";
    return "short " + formatMoney(runway.shortfall, currency) + " at opening";
  }

  function runwayScore(runway) {
    if (runway.status === "shortfall") return [0, 0 - runway.shortfall];
    if (runway.status === "finite") return [1, runway.months];
    return [2, runway.cash_after_one_time];
  }

  function cmp(a, b) {
    for (var i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] < b[i]) return -1;
      if (a[i] > b[i]) return 1;
    }
    return a.length - b.length;
  }

  function best(rows, score, preferLow) {
    var top = null, names = [];
    rows.forEach(function (row) {
      var v = score(row);
      var better = top === null || (preferLow ? cmp(v, top) < 0 : cmp(v, top) > 0);
      if (better) { top = v; names = [row.name]; }
      else if (cmp(v, top) === 0) names.push(row.name);
    });
    return { best: top, names: names };
  }

  function findRow(rows, name) {
    for (var i = 0; i < rows.length; i++) if (rows[i].name === name) return rows[i];
    return null;
  }

  function winnersFor(rows, currency) {
    function money(v) { return formatMoney(v, currency); }
    var out = [], b;

    b = best(rows, function (r) { return [r.analysis.one_time.total]; }, true);
    out.push({
      metric: "one_time_total",
      title: "Cheapest to launch",
      winners: b.names,
      statement: "Cheapest to launch: " + joinNames(b.names) + " (" + money(b.best[0]) + " one-time, " +
        "including contingency)."
    });

    b = best(rows, function (r) { return [r.analysis.monthly.total]; }, true);
    out.push({
      metric: "monthly_burn",
      title: "Lowest monthly burn",
      winners: b.names,
      statement: "Lowest monthly burn: " + joinNames(b.names) + " (" + money(b.best[0]) + " a month)."
    });

    b = best(rows, function (r) { return runwayScore(r.analysis.runway); }, false);
    var t = runwayText(findRow(rows, b.names[0]).analysis.runway, currency);
    var statement;
    if (b.best[0] === 0) {
      statement = "Longest runway: none of the scenarios can open with the starting cash; " +
        joinNames(b.names) + " comes closest (" + t + ").";
    } else {
      statement = "Longest runway: " + joinNames(b.names) + " (" + t + ").";
    }
    out.push({ metric: "runway", title: "Longest runway", winners: b.names, statement: statement });

    var defined = rows.filter(function (r) { return r.analysis.break_even.status === "ok"; });
    var names;
    if (defined.length) {
      b = best(defined, function (r) { return [r.analysis.break_even.units]; }, true);
      names = b.names;
      var whole = findRow(defined, names[0]).analysis.break_even.units_whole;
      statement = "Fewest sales needed to break even: " + joinNames(names) +
        " (" + formatNumber(whole, 0) + " units a month).";
    } else {
      names = [];
      statement = "Fewest sales needed to break even: not available, because break-even is " +
        "undefined or not calculated in every scenario.";
    }
    out.push({ metric: "break_even_units", title: "Fewest sales to break even", winners: names, statement: statement });
    return out;
  }

  function compare(model) {
    var rows = model.scenarios.map(function (sc) {
      return {
        name: sc.name,
        description: sc.description,
        one_time_factor: sc.one_time_factor,
        monthly_factor: sc.monthly_factor,
        overrides: sc.overrides.map(function (o) { return { item: o.item, kind: o.kind, amount: o.amount }; }),
        revenue_overrides: hasKeys(sc.revenue) ? Object.assign({}, sc.revenue) : null,
        analysis: analyze(applyScenario(model, sc))
      };
    });
    return { scenarios: rows, winners: rows.length ? winnersFor(rows, model.currency) : [] };
  }

  // -------------------------------------------------------- xlsx.py
  var SHEET_FOOTER = "These figures are only as good as the assumptions entered. This is a " +
    "planning estimate, not financial advice and not market data.";

  function colLetter(index) {
    var out = "";
    var n = index;
    while (n > 0) {
      var rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  function cleanXmlText(v) {
    return String(v).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
  }

  function xe(v) {
    return cleanXmlText(v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function numXmlStr(v) {
    if (Number.isInteger(v) && Math.abs(v) < 1e15) return String(v);
    return String(v);
  }

  function currencyNumFmt(currency) {
    var sym = CURRENCY_SYMBOLS[currency];
    var quoted = sym ? ('"' + sym + '"') : ('"' + cleanXmlText(currency).replace(/"/g, "") + ' "');
    return quoted + "#,##0.00;-" + quoted + "#,##0.00;" + quoted + "0.00";
  }

  function effectiveScenarios(report) {
    if (report.comparison && report.comparison.scenarios && report.comparison.scenarios.length) {
      return report.comparison.scenarios;
    }
    return [{
      name: "standard",
      description: "The plan as entered.",
      one_time_factor: 1,
      monthly_factor: 1,
      overrides: [],
      revenue_overrides: null,
      analysis: report.analysis
    }];
  }

  function baseRevenueFields(analysis) {
    var be = analysis.break_even;
    if (be.status === "no_revenue") return null;
    return {
      unit_price: be.unit_price,
      variable_cost_per_unit: be.variable_cost_per_unit,
      monthly_units: be.monthly_units,
      fixed_cost_override: be.fixed_cost_source === "override" ? be.fixed_costs : null
    };
  }

  function runwayCached(rw) {
    if (!rw) return "N/A";
    if (rw.status === "shortfall") return "Shortfall";
    if (rw.status === "unlimited") return "Unlimited";
    return rw.months;
  }

  function createSharedStrings() {
    var map = Object.create(null);
    var values = [];
    return {
      add: function (text) {
        var clean = cleanXmlText(text);
        if (Object.prototype.hasOwnProperty.call(map, clean)) return map[clean];
        var idx = values.length;
        map[clean] = idx;
        values.push(clean);
        return idx;
      },
      toXml: function () {
        var parts = [
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
          '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="' +
            values.length + '" uniqueCount="' + values.length + '">'
        ];
        values.forEach(function (t) {
          var esc = cleanXmlText(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          if (t !== t.trim() || t.indexOf("\n") !== -1) {
            parts.push('<si><t xml:space="preserve">' + esc + "</t></si>");
          } else {
            parts.push("<si><t>" + esc + "</t></si>");
          }
        });
        parts.push("</sst>");
        return parts.join("");
      }
    };
  }

  function createSheet(ss) {
    var rows = {};
    var heights = {};
    var merges = [];
    var widths = {};
    function put(r, c, xml) {
      if (!rows[r]) rows[r] = {};
      rows[r][c] = xml;
    }
    return {
      setColWidth: function (c, w) { widths[c] = Math.max(widths[c] || 0, w); },
      setRowHeight: function (r, h) { heights[r] = h; },
      merge: function (r1, c1, r2, c2) { merges.push(colLetter(c1) + r1 + ":" + colLetter(c2) + r2); },
      blank: function (r, c, s) { put(r, c, '<c r="' + colLetter(c) + r + '" s="' + (s || 0) + '"/>'); },
      text: function (r, c, v, s) {
        var idx = ss.add(v);
        put(r, c, '<c r="' + colLetter(c) + r + '" t="s" s="' + (s || 0) + '"><v>' + idx + "</v></c>");
      },
      number: function (r, c, v, s) {
        put(r, c, '<c r="' + colLetter(c) + r + '" s="' + (s || 0) + '"><v>' + numXmlStr(v) + "</v></c>");
      },
      formula: function (r, c, expr, cached, sNum, sStr) {
        var ref = colLetter(c) + r;
        var clean = expr.charAt(0) === "=" ? expr.slice(1) : expr;
        var fXml = "<f>" + clean.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</f>";
        if (typeof cached === "string") {
          var st = sStr !== undefined ? sStr : sNum;
          var vXml = "<v>" + cleanXmlText(cached).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</v>";
          put(r, c, '<c r="' + ref + '" t="str" s="' + st + '">' + fXml + vXml + "</c>");
        } else {
          put(r, c, '<c r="' + ref + '" s="' + sNum + '">' + fXml + "<v>" + numXmlStr(cached) + "</v></c>");
        }
      },
      fillBanner: function (r, c1, c2, text, s) {
        this.text(r, c1, text, s);
        for (var c = c1 + 1; c <= c2; c++) this.blank(r, c, s);
        if (c2 > c1) this.merge(r, c1, r, c2);
      },
      toXml: function (tabSelected) {
        var rKeys = Object.keys(rows).map(Number).sort(function (a, b) { return a - b; });
        var maxRow = rKeys.length ? rKeys[rKeys.length - 1] : 1;
        var maxCol = 1;
        rKeys.forEach(function (rk) {
          Object.keys(rows[rk]).forEach(function (ck) { if (Number(ck) > maxCol) maxCol = Number(ck); });
        });
        var parts = [
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
          '<dimension ref="A1:' + colLetter(maxCol) + maxRow + '"/>',
          "<sheetViews><sheetView" + (tabSelected ? ' tabSelected="1"' : "") + ' workbookViewId="0"/></sheetViews>',
          '<sheetFormatPr defaultRowHeight="20"/>'
        ];
        var wKeys = Object.keys(widths).map(Number).sort(function (a, b) { return a - b; });
        if (wKeys.length) {
          parts.push("<cols>");
          wKeys.forEach(function (ck) {
            parts.push('<col min="' + ck + '" max="' + ck + '" width="' + widths[ck].toFixed(2) + '" customWidth="1"/>');
          });
          parts.push("</cols>");
        }
        parts.push("<sheetData>");
        rKeys.forEach(function (rk) {
          var htAttr = heights[rk] !== undefined ? ' ht="' + heights[rk] + '" customHeight="1"' : "";
          parts.push('<row r="' + rk + '"' + htAttr + ">");
          var cKeys = Object.keys(rows[rk]).map(Number).sort(function (a, b) { return a - b; });
          cKeys.forEach(function (ck) { parts.push(rows[rk][ck]); });
          parts.push("</row>");
        });
        parts.push("</sheetData>");
        if (merges.length) {
          parts.push('<mergeCells count="' + merges.length + '">');
          merges.forEach(function (ref) { parts.push('<mergeCell ref="' + ref + '"/>'); });
          parts.push("</mergeCells>");
        }
        parts.push("</worksheet>");
        return parts.join("");
      }
    };
  }

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(str);
    var encoded = unescape(encodeURIComponent(str));
    var out = new Uint8Array(encoded.length);
    for (var i = 0; i < encoded.length; i++) out[i] = encoded.charCodeAt(i);
    return out;
  }

  function makeStoreZip(files) {
    var locals = [];
    var centrals = [];
    var offset = 0;
    files.forEach(function (f) {
      var nameBytes = utf8Bytes(f.name);
      var dataBytes = utf8Bytes(f.content);
      var crc = crc32(dataBytes);
      var lh = new Uint8Array(30 + nameBytes.length);
      var lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, 0, true);
      lv.setUint16(12, 0x0021, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, dataBytes.length, true);
      lv.setUint32(22, dataBytes.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);
      locals.push(lh, dataBytes);

      var ch = new Uint8Array(46 + nameBytes.length);
      var cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x0021, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, dataBytes.length, true);
      cv.setUint32(24, dataBytes.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);
      centrals.push(ch);

      offset += lh.length + dataBytes.length;
    });

    var cdSize = centrals.reduce(function (acc, b) { return acc + b.length; }, 0);
    var eocd = new Uint8Array(22);
    var ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    var total = offset + cdSize + 22;
    var out = new Uint8Array(total);
    var pos = 0;
    locals.concat(centrals, [eocd]).forEach(function (chunk) {
      out.set(chunk, pos);
      pos += chunk.length;
    });
    return out;
  }

  function buildStylesXml(currency) {
    var currFmt = xe(currencyNumFmt(currency));
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<numFmts count="6">' +
      '<numFmt numFmtId="164" formatCode="' + currFmt + '"/>' +
      '<numFmt numFmtId="165" formatCode="#,##0"/>' +
      '<numFmt numFmtId="166" formatCode="#,##0.00"/>' +
      '<numFmt numFmtId="167" formatCode="0.00"/>' +
      '<numFmt numFmtId="168" formatCode="0.0%"/>' +
      '<numFmt numFmtId="169" formatCode="0.00&quot;x&quot;"/>' +
      "</numFmts>" +
      '<fonts count="8">' +
      '<font><sz val="11"/><color rgb="FF1F2328"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="10"/><color rgb="FF8A4B00"/><name val="Calibri"/></font>' +
      '<font><i/><sz val="10"/><color rgb="FF57606A"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="11"/><color rgb="FF1F3864"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
      '<font><sz val="11"/><color rgb="FF0B5CAD"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="11"/><color rgb="FF1F2328"/><name val="Calibri"/></font>' +
      "</fonts>" +
      '<fills count="8">' +
      '<fill><patternFill patternType="none"/></fill>' +
      '<fill><patternFill patternType="gray125"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FF1F3864"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF8E1"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFD9E2F3"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FF2F5597"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFEEF4FB"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFF2F4F8"/><bgColor indexed="64"/></patternFill></fill>' +
      "</fills>" +
      '<borders count="3">' +
      "<border><left/><right/><top/><bottom/><diagonal/></border>" +
      '<border><left style="thin"><color rgb="FFD0D7DE"/></left><right style="thin"><color rgb="FFD0D7DE"/></right>' +
      '<top style="thin"><color rgb="FFD0D7DE"/></top><bottom style="thin"><color rgb="FFD0D7DE"/></bottom><diagonal/></border>' +
      '<border><left style="thin"><color rgb="FFD0D7DE"/></left><right style="thin"><color rgb="FFD0D7DE"/></right>' +
      '<top style="thin"><color rgb="FF1F3864"/></top><bottom style="double"><color rgb="FF1F3864"/></bottom><diagonal/></border>' +
      "</borders>" +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="27">' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>' +
      '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="4" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="5" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="5" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>' +
      '<xf numFmtId="0" fontId="6" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="164" fontId="6" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="168" fontId="6" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="165" fontId="6" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="169" fontId="6" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="164" fontId="7" fillId="7" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="7" fillId="7" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
      '<xf numFmtId="168" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="165" fontId="4" fillId="7" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="167" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="167" fontId="4" fillId="7" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="164" fontId="4" fillId="7" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="3" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>' +
      '<xf numFmtId="0" fontId="4" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
      "</cellXfs>" +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      "</styleSheet>";
  }

  function buildXlsx(report) {
    var scenarios = effectiveScenarios(report);
    var a = report.analysis;
    var ss = createSharedStrings();
    var nSc = scenarios.length;
    var lastInpCol = 3 + nSc;

    // Sheet 2: Inputs
    var inp = createSheet(ss);
    inp.setColWidth(1, 34); inp.setColWidth(2, 24); inp.setColWidth(3, 16);
    for (var i = 0; i < nSc; i++) inp.setColWidth(4 + i, 16);
    inp.setRowHeight(1, 28);
    inp.fillBanner(1, 1, lastInpCol, a.name + " - Editable Inputs", 1);
    inp.setRowHeight(2, 24);
    inp.fillBanner(2, 1, lastInpCol, report.label || "Assumptions only: edit blue cells to update the Summary sheet live.", report.label ? 2 : 3);

    inp.fillBanner(4, 1, lastInpCol, "GLOBAL ASSUMPTIONS (Edit blue cells)", 4);
    inp.text(5, 1, "Currency", 7); inp.text(5, 2, "Display code", 8); inp.text(5, 3, a.currency, 9);
    inp.text(6, 1, "Starting Cash", 7); inp.text(6, 2, "Available before opening", 8); inp.number(6, 3, a.starting_cash, 10);
    inp.text(7, 1, "Contingency Buffer (%)", 7); inp.text(7, 2, "Added to one-time subtotal", 8); inp.number(7, 3, a.one_time.contingency_pct / 100, 11);

    inp.fillBanner(9, 1, lastInpCol, "SCENARIO ASSUMPTIONS", 4);
    inp.text(10, 1, "Assumption", 5); inp.text(10, 2, "Notes", 5); inp.text(10, 3, "Base Plan", 6);
    scenarios.forEach(function (sc, idx) { inp.text(10, 4 + idx, sc.name, 6); });

    inp.text(11, 1, "One-Time Cost Factor", 7); inp.text(11, 2, "Multiplies base one-time items", 8); inp.number(11, 3, 1, 13);
    inp.text(12, 1, "Monthly Cost Factor", 7); inp.text(12, 2, "Multiplies base monthly items", 8); inp.number(12, 3, 1, 13);
    scenarios.forEach(function (sc, idx) {
      inp.number(11, 4 + idx, sc.one_time_factor, 13);
      inp.number(12, 4 + idx, sc.monthly_factor, 13);
    });

    var baseRev = baseRevenueFields(a);
    [
      [13, "Price per Unit", "Selling price per sale", "unit_price", 10, 14],
      [14, "Variable Cost per Unit", "Direct cost per sale", "variable_cost_per_unit", 10, 14],
      [15, "Expected Monthly Sales (Units)", "Assumed monthly volume", "monthly_units", 12, 18],
      [16, "Fixed-Cost Override (Optional)", "Replaces monthly burn in break-even", "fixed_cost_override", 10, 14]
    ].forEach(function (spec) {
      var r = spec[0], label = spec[1], note = spec[2], key = spec[3], stIn = spec[4], stF = spec[5];
      inp.text(r, 1, label, 7); inp.text(r, 2, note, 8);
      var baseVal = baseRev ? baseRev[key] : null;
      if (baseVal !== null && baseVal !== undefined) inp.number(r, 3, baseVal, stIn);
      else inp.blank(r, 3, stIn);
      scenarios.forEach(function (sc, idx) {
        var c = 4 + idx;
        var scOv = sc.revenue_overrides || {};
        var scRev = baseRevenueFields(sc.analysis);
        var scVal = scRev ? scRev[key] : null;
        if (Object.prototype.hasOwnProperty.call(scOv, key) && scOv[key] !== null && scOv[key] !== undefined) {
          inp.number(r, c, scVal, stIn);
        } else {
          inp.formula(r, c, 'IF($C' + r + '="","",$C' + r + ")", scVal !== null && scVal !== undefined ? scVal : "", stF, 22);
        }
      });
    });

    function hasOverride(sc, kind, name) {
      return sc.overrides.some(function (o) { return o.kind === kind && o.item === name; });
    }

    inp.fillBanner(18, 1, lastInpCol, "ONE-TIME OPENING COSTS (Paid once before or at opening)", 4);
    inp.text(19, 1, "Item", 5); inp.text(19, 2, "Category", 5); inp.text(19, 3, "Base Amount", 6);
    scenarios.forEach(function (sc, idx) { inp.text(19, 4 + idx, sc.name, 6); });
    var otItems = a.one_time.items;
    var otStart = 20;
    var otEnd = otItems.length ? (otStart + otItems.length - 1) : otStart;
    if (otItems.length) {
      otItems.forEach(function (item, idx) {
        var r = otStart + idx;
        inp.text(r, 1, item.name, 7); inp.text(r, 2, item.category, 8); inp.number(r, 3, item.amount, 10);
        scenarios.forEach(function (sc, si) {
          var c = 4 + si, col = colLetter(c);
          var amt = sc.analysis.one_time.items[idx].amount;
          if (hasOverride(sc, "one_time", item.name)) inp.number(r, c, amt, 10);
          else inp.formula(r, c, "ROUND($C" + r + "*" + col + "$11,2)", amt, 14);
        });
      });
    } else {
      inp.text(otStart, 1, "(none entered)", 8); inp.text(otStart, 2, "", 8); inp.number(otStart, 3, 0, 10);
      scenarios.forEach(function (sc, si) {
        var c = 4 + si, col = colLetter(c);
        inp.formula(otStart, c, "ROUND($C" + otStart + "*" + col + "$11,2)", 0, 14);
      });
    }
    var otTotalRow = otEnd + 1;
    inp.text(otTotalRow, 1, "One-Time Subtotal", 16); inp.blank(otTotalRow, 2, 16);
    inp.formula(otTotalRow, 3, "ROUND(SUM(C" + otStart + ":C" + otEnd + "),2)", a.one_time.subtotal, 15);
    scenarios.forEach(function (sc, si) {
      var c = 4 + si, col = colLetter(c);
      inp.formula(otTotalRow, c, "ROUND(SUM(" + col + otStart + ":" + col + otEnd + "),2)", sc.analysis.one_time.subtotal, 15);
    });

    var moSec = otTotalRow + 2, moHead = moSec + 1, moStart = moHead + 1;
    inp.fillBanner(moSec, 1, lastInpCol, "MONTHLY RECURRING COSTS (Paid every month, sales or not)", 4);
    inp.text(moHead, 1, "Item", 5); inp.text(moHead, 2, "Category", 5); inp.text(moHead, 3, "Base Amount", 6);
    scenarios.forEach(function (sc, idx) { inp.text(moHead, 4 + idx, sc.name, 6); });
    var moItems = a.monthly.items;
    var moEnd = moItems.length ? (moStart + moItems.length - 1) : moStart;
    if (moItems.length) {
      moItems.forEach(function (item, idx) {
        var r = moStart + idx;
        inp.text(r, 1, item.name, 7); inp.text(r, 2, item.category, 8); inp.number(r, 3, item.amount, 10);
        scenarios.forEach(function (sc, si) {
          var c = 4 + si, col = colLetter(c);
          var amt = sc.analysis.monthly.items[idx].amount;
          if (hasOverride(sc, "monthly", item.name)) inp.number(r, c, amt, 10);
          else inp.formula(r, c, "ROUND($C" + r + "*" + col + "$12,2)", amt, 14);
        });
      });
    } else {
      inp.text(moStart, 1, "(none entered)", 8); inp.text(moStart, 2, "", 8); inp.number(moStart, 3, 0, 10);
      scenarios.forEach(function (sc, si) {
        var c = 4 + si, col = colLetter(c);
        inp.formula(moStart, c, "ROUND($C" + moStart + "*" + col + "$12,2)", 0, 14);
      });
    }
    var moTotalRow = moEnd + 1;
    inp.text(moTotalRow, 1, "Monthly Fixed Burn", 16); inp.blank(moTotalRow, 2, 16);
    inp.formula(moTotalRow, 3, "ROUND(SUM(C" + moStart + ":C" + moEnd + "),2)", a.monthly.total, 15);
    scenarios.forEach(function (sc, si) {
      var c = 4 + si, col = colLetter(c);
      inp.formula(moTotalRow, c, "ROUND(SUM(" + col + moStart + ":" + col + moEnd + "),2)", sc.analysis.monthly.total, 15);
    });
    var inputsXml = inp.toXml(false);

    // Sheet 1: Summary
    var sum = createSheet(ss);
    var notesCol = 2 + nSc;
    sum.setColWidth(1, 36);
    for (var sIdx = 0; sIdx < nSc; sIdx++) sum.setColWidth(2 + sIdx, 18);
    sum.setColWidth(notesCol, 42);
    sum.setRowHeight(1, 28);
    sum.fillBanner(1, 1, notesCol, a.name + " - Startup Cost Summary", 1);
    sum.setRowHeight(2, 24);
    sum.fillBanner(2, 1, notesCol, report.label || "Planning estimate only - assumptions entered by user.", report.label ? 2 : 3);
    sum.fillBanner(3, 1, notesCol, "Every metric below recalculates live from the Inputs tab (edit blue cells on Inputs).", 3);

    sum.text(5, 1, "Metric", 5);
    scenarios.forEach(function (sc, idx) { sum.text(5, 2 + idx, sc.name, 6); });
    sum.text(5, notesCol, "How it is calculated", 5);

    sum.setRowHeight(6, 28);
    sum.text(6, 1, "Scenario Description", 25);
    scenarios.forEach(function (sc, idx) { sum.text(6, 2 + idx, sc.description || "", 25); });
    sum.text(6, notesCol, "Scenario assumptions defined on Inputs", 25);

    sum.fillBanner(7, 1, notesCol, "OPENING COSTS & CASH", 4);
    sum.text(8, 1, "Opening Cost (One-Time Subtotal)", 7); sum.text(8, notesCol, "Sum of one-time opening items on Inputs", 8);
    sum.text(9, 1, "Contingency Buffer", 7); sum.text(9, notesCol, "Opening Cost x Contingency %", 8);
    sum.text(10, 1, "Total Opening Cost", 16); sum.text(10, notesCol, "Opening Cost + Contingency Buffer", 8);
    sum.text(11, 1, "Starting Cash", 7); sum.text(11, notesCol, "Cash available before opening (Inputs)", 8);
    sum.text(12, 1, "Cash After Opening", 7); sum.text(12, notesCol, "Starting Cash - Total Opening Cost", 8);
    sum.text(13, 1, "Opening Shortfall", 7); sum.text(13, notesCol, "Extra cash needed just to open (if any)", 8);

    sum.fillBanner(14, 1, notesCol, "MONTHLY BURN & RUNWAY", 4);
    sum.text(15, 1, "Monthly Fixed Burn", 26); sum.text(15, notesCol, "Sum of monthly recurring items on Inputs", 8);
    sum.text(16, 1, "Cash Runway (Months, No Sales)", 26); sum.text(16, notesCol, "Cash After Opening / Monthly Fixed Burn", 8);

    sum.fillBanner(17, 1, notesCol, "UNIT ECONOMICS, BREAK-EVEN & PAYBACK", 4);
    sum.text(18, 1, "Price per Unit", 7); sum.text(18, notesCol, "Selling price from Inputs", 8);
    sum.text(19, 1, "Variable Cost per Unit", 7); sum.text(19, notesCol, "Direct variable cost per unit from Inputs", 8);
    sum.text(20, 1, "Gross Margin per Unit", 26); sum.text(20, notesCol, "Price per Unit - Variable Cost per Unit", 8);
    sum.text(21, 1, "Gross Margin (%)", 7); sum.text(21, notesCol, "Gross Margin per Unit / Price per Unit", 8);
    sum.text(22, 1, "Break-Even Fixed Cost Basis", 7); sum.text(22, notesCol, "Fixed-Cost Override if set, else Monthly Burn", 8);
    sum.text(23, 1, "Break-Even Units / Month", 26); sum.text(23, notesCol, "Fixed Cost Basis / Gross Margin (rounded up)", 8);
    sum.text(24, 1, "Break-Even Monthly Revenue", 7); sum.text(24, notesCol, "(Fixed Cost Basis / Gross Margin) x Price", 8);
    sum.text(25, 1, "Expected Monthly Sales (Units)", 7); sum.text(25, notesCol, "Assumed monthly sales volume from Inputs", 8);
    sum.text(26, 1, "Monthly Net Profit (at Expected Sales)", 7); sum.text(26, notesCol, "(Expected Units x Gross Margin) - Fixed Basis", 8);
    sum.text(27, 1, "Payback Months", 26); sum.text(27, notesCol, "Total Opening Cost / Monthly Net Profit", 8);
    sum.text(28, 1, "Cash Runway With Expected Sales (Months)", 7); sum.text(28, notesCol, "Cash After Opening / Net Monthly Burn", 8);

    scenarios.forEach(function (sc, idx) {
      var c = 2 + idx, col = colLetter(c), inpCol = colLetter(4 + idx);
      var sa = sc.analysis, ot = sa.one_time, mo = sa.monthly, rw = sa.runway, be = sa.break_even, rr = sa.runway_with_revenue;

      sum.formula(8, c, "ROUND(SUM(Inputs!" + inpCol + otStart + ":" + inpCol + otEnd + "),2)", ot.subtotal, 14);
      sum.formula(9, c, "ROUND(" + col + "8*Inputs!$C$7,2)", ot.contingency_amount, 14);
      sum.formula(10, c, "ROUND(SUM(" + col + "8:" + col + "9),2)", ot.total, 15);
      sum.formula(11, c, "Inputs!$C$6", sa.starting_cash, 14);
      sum.formula(12, c, "ROUND(" + col + "11-" + col + "10,2)", rw.cash_after_one_time, 14);
      sum.formula(13, c, "IF(" + col + "12<0,ROUND(-" + col + "12,2),0)", rw.shortfall, 14);
      sum.formula(15, c, "ROUND(SUM(Inputs!" + inpCol + moStart + ":" + inpCol + moEnd + "),2)", mo.total, 24);
      sum.formula(16, c,
        "IF(" + col + '12<0,"Shortfall",IF(' + col + '15<=0,"Unlimited",IFERROR(ROUND(' + col + "12/" + col + '15,2),"Unlimited")))',
        runwayCached(rw), 21, 23);

      sum.formula(18, c, "IF(Inputs!" + inpCol + '13="","N/A",Inputs!' + inpCol + "13)", be.unit_price !== null ? be.unit_price : "N/A", 14, 22);
      sum.formula(19, c, "IF(Inputs!" + inpCol + '14="","N/A",Inputs!' + inpCol + "14)", be.variable_cost_per_unit !== null ? be.variable_cost_per_unit : "N/A", 14, 22);
      sum.formula(20, c, "IF(OR(NOT(ISNUMBER(" + col + "18)),NOT(ISNUMBER(" + col + '19))),"N/A",ROUND(' + col + "18-" + col + "19,2))",
        be.contribution_margin !== null ? be.contribution_margin : "N/A", 24, 23);
      var mPct = be.margin_pct !== null ? Math.round(be.margin_pct * 100) / 10000 : "N/A";
      sum.formula(21, c, "IF(OR(NOT(ISNUMBER(" + col + "20)),NOT(ISNUMBER(" + col + '18))),"N/A",IF(' + col + '18<=0,"N/A",IFERROR(ROUND(' + col + "20/" + col + '18,4),"N/A")))',
        mPct, 17, 22);
      sum.formula(22, c, "IF(NOT(ISNUMBER(" + col + '20)),"N/A",IF(Inputs!' + inpCol + '16="",' + col + "15,ROUND(Inputs!" + inpCol + "16,2)))",
        be.fixed_costs !== null ? be.fixed_costs : "N/A", 14, 22);

      var beUnits = be.status === "ok" ? be.units_whole : (be.status === "undefined" ? "Undefined" : "N/A");
      var beRev = be.status === "ok" ? be.revenue : (be.status === "undefined" ? "Undefined" : "N/A");
      sum.formula(23, c, "IF(NOT(ISNUMBER(" + col + '20)),"N/A",IF(' + col + '20<=0,"Undefined",IFERROR(ROUNDUP(ROUND(' + col + "22/" + col + '20,6),0),"Undefined")))',
        beUnits, 19, 23);
      sum.formula(24, c, "IF(NOT(ISNUMBER(" + col + '20)),"N/A",IF(' + col + '20<=0,"Undefined",IFERROR(ROUND((' + col + "22/" + col + "20)*" + col + '18,2),"Undefined")))',
        beRev, 14, 22);
      sum.formula(25, c, "IF(OR(NOT(ISNUMBER(" + col + "20)),Inputs!" + inpCol + '15=""),"N/A",Inputs!' + inpCol + "15)",
        be.monthly_units !== null ? be.monthly_units : "N/A", 18, 22);
      sum.formula(26, c, "IF(OR(NOT(ISNUMBER(" + col + "20)),NOT(ISNUMBER(" + col + '25))),"N/A",ROUND(ROUND(' + col + "25*" + col + "20,2)-" + col + "22,2))",
        be.monthly_profit !== null ? be.monthly_profit : "N/A", 14, 22);

      var pb = be.months_status === "ok" ? be.months_to_break_even : (be.months_status === "never" ? "Never" : "N/A");
      sum.formula(27, c, "IF(NOT(ISNUMBER(" + col + '26)),"N/A",IF(' + col + '26<=0,"Never",IFERROR(ROUND(' + col + "10/" + col + '26,2),"Never")))',
        pb, 21, 23);
      sum.formula(28, c,
        "IF(OR(NOT(ISNUMBER(" + col + "20)),NOT(ISNUMBER(" + col + '25))),"N/A",IF(' + col + '12<0,"Shortfall",IF(ROUND(' +
        col + "15-ROUND(" + col + "25*" + col + '20,2),2)<=0,"Unlimited",IFERROR(ROUND(' + col + "12/ROUND(" + col + "15-ROUND(" +
        col + "25*" + col + '20,2),2),2),"Unlimited"))))',
        runwayCached(rr), 20, 22);
    });

    var firstSc = colLetter(2), lastSc = colLetter(1 + nSc);
    sum.fillBanner(30, 1, notesCol, "SCENARIO HIGHLIGHTS", 4);
    var minOt = Math.min.apply(null, scenarios.map(function (s) { return s.analysis.one_time.total; }));
    var minBurn = Math.min.apply(null, scenarios.map(function (s) { return s.analysis.monthly.total; }));
    var winnersMap = {};
    ((report.comparison && report.comparison.winners) || []).forEach(function (w) { winnersMap[w.metric] = w.statement; });
    sum.text(31, 1, "Lowest Total Opening Cost", 7);
    sum.formula(31, 2, "MIN(" + firstSc + "10:" + lastSc + "10)", minOt, 24);
    for (var cc = 3; cc < notesCol; cc++) sum.blank(31, cc, 7);
    sum.text(31, notesCol, winnersMap.one_time_total || "", 8);
    sum.text(32, 1, "Lowest Monthly Fixed Burn", 7);
    sum.formula(32, 2, "MIN(" + firstSc + "15:" + lastSc + "15)", minBurn, 24);
    for (var cc2 = 3; cc2 < notesCol; cc2++) sum.blank(32, cc2, 7);
    sum.text(32, notesCol, winnersMap.monthly_burn || "", 8);

    var curRow = 33;
    [["runway", "Longest Cash Runway"], ["break_even_units", "Fewest Break-Even Units / Month"]].forEach(function (pair) {
      if (winnersMap[pair[0]]) {
        sum.text(curRow, 1, pair[1], 7);
        sum.fillBanner(curRow, 2, notesCol, winnersMap[pair[0]], 8);
        curRow++;
      }
    });
    sum.fillBanner(curRow + 1, 1, notesCol, SHEET_FOOTER, 3);
    var summaryXml = sum.toXml(true);

    return makeStoreZip([
      {
        name: "[Content_Types].xml",
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
          '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
          "</Types>"
      },
      {
        name: "_rels/.rels",
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          "</Relationships>"
      },
      {
        name: "xl/workbook.xml",
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
          'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<sheets><sheet name="Summary" sheetId="1" r:id="rId1"/>' +
          '<sheet name="Inputs" sheetId="2" r:id="rId2"/></sheets>' +
          '<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>'
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
          '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
          '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
          "</Relationships>"
      },
      { name: "xl/styles.xml", content: buildStylesXml(a.currency) },
      { name: "xl/sharedStrings.xml", content: ss.toXml() },
      { name: "xl/worksheets/sheet1.xml", content: summaryXml },
      { name: "xl/worksheets/sheet2.xml", content: inputsXml }
    ]);
  }

  function safeCsvText(v) {
    var s = String(v);
    return (s && "=+-@".indexOf(s.charAt(0)) !== -1) ? "'" + s : s;
  }

  function csvCell(v) {
    var s = v === null || v === undefined ? "" : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function renderSheetsCsv(report) {
    var scenarios = effectiveScenarios(report);
    var a = report.analysis;
    var baseRev = baseRevenueFields(a);
    var nSc = scenarios.length;
    var allCols = [];
    for (var i = 0; i <= nSc; i++) allCols.push(colLetter(3 + i));

    var otItems = a.one_time.items;
    var otStart = 41, otEnd = otStart + Math.max(1, otItems.length) - 1, otTotal = otEnd + 1;
    var moItems = a.monthly.items;
    var moStart = otTotal + 4, moEnd = moStart + Math.max(1, moItems.length) - 1;

    var rows = [];
    function add(arr) { rows.push(arr); }
    function hasOv(sc, kind, name) { return sc.overrides.some(function (o) { return o.kind === kind && o.item === name; }); }
    function kpi(label, note, fn) { add([label, note].concat(allCols.map(fn))); }

    add([safeCsvText("Startup Cost Calculator - " + a.name)]);
    add([safeCsvText(report.label || "Assumptions only: edit inputs below to recalculate live.")]);
    add([]);
    add(["Currency", "Display code", safeCsvText(a.currency)]);
    add(["Starting Cash", "Available before opening", a.starting_cash]);
    add(["Contingency Buffer (%)", "Decimal (e.g. 0.1 = 10%)", a.one_time.contingency_pct / 100]);
    add([]);
    add(["SCENARIO COMPARISON (LIVE FORMULAS)"]);
    add(["Metric", "Notes", "Base Plan"].concat(scenarios.map(function (s) { return safeCsvText(s.name); })));

    kpi("Opening Cost (One-Time Subtotal)", "Sum of one-time costs", function (c) { return "=ROUND(SUM(" + c + otStart + ":" + c + otEnd + "),2)"; });
    kpi("Contingency Buffer", "Opening Cost x Contingency %", function (c) { return "=ROUND(" + c + "10*$C$6,2)"; });
    kpi("Total Opening Cost", "Opening Cost + Contingency", function (c) { return "=ROUND(SUM(" + c + "10:" + c + "11),2)"; });
    kpi("Starting Cash", "Cash before opening", function () { return "=$C$5"; });
    kpi("Cash After Opening", "Starting Cash - Total Opening Cost", function (c) { return "=ROUND(" + c + "13-" + c + "12,2)"; });
    kpi("Opening Shortfall", "Extra cash needed to open", function (c) { return "=IF(" + c + "14<0,ROUND(-" + c + "14,2),0)"; });
    kpi("Monthly Fixed Burn", "Sum of monthly recurring costs", function (c) { return "=ROUND(SUM(" + c + moStart + ":" + c + moEnd + "),2)"; });
    kpi("Cash Runway (Months, No Sales)", "Cash After Opening / Monthly Burn", function (c) {
      return "=IF(" + c + '14<0,"Shortfall",IF(' + c + '16<=0,"Unlimited",IFERROR(ROUND(' + c + "14/" + c + '16,2),"Unlimited")))';
    });
    kpi("Price per Unit", "Selling price", function (c) { return "=IF(" + c + '34="","N/A",' + c + "34)"; });
    kpi("Variable Cost per Unit", "Direct cost per sale", function (c) { return "=IF(" + c + '35="","N/A",' + c + "35)"; });
    kpi("Gross Margin per Unit", "Price - Variable Cost", function (c) { return "=IF(OR(NOT(ISNUMBER(" + c + "18)),NOT(ISNUMBER(" + c + '19))),"N/A",ROUND(' + c + "18-" + c + "19,2))"; });
    kpi("Gross Margin (%)", "Gross Margin / Price", function (c) { return "=IF(OR(NOT(ISNUMBER(" + c + "20)),NOT(ISNUMBER(" + c + '18))),"N/A",IF(' + c + '18<=0,"N/A",IFERROR(ROUND(' + c + "20/" + c + '18,4),"N/A")))'; });
    kpi("Break-Even Fixed Cost Basis", "Override if set, else Monthly Burn", function (c) { return "=IF(NOT(ISNUMBER(" + c + '20)),"N/A",IF(' + c + '37="",' + c + "16,ROUND(" + c + "37,2)))"; });
    kpi("Break-Even Units / Month", "Rounded up to whole units", function (c) { return "=IF(NOT(ISNUMBER(" + c + '20)),"N/A",IF(' + c + '20<=0,"Undefined",IFERROR(ROUNDUP(ROUND(' + c + "22/" + c + '20,6),0),"Undefined")))'; });
    kpi("Break-Even Monthly Revenue", "Sales needed to cover fixed costs", function (c) { return "=IF(NOT(ISNUMBER(" + c + '20)),"N/A",IF(' + c + '20<=0,"Undefined",IFERROR(ROUND((' + c + "22/" + c + "20)*" + c + '18,2),"Undefined")))'; });
    kpi("Expected Monthly Sales (Units)", "Assumed monthly sales", function (c) { return "=IF(OR(NOT(ISNUMBER(" + c + "20))," + c + '36=""),"N/A",' + c + "36)"; });
    kpi("Monthly Net Profit (at Expected Sales)", "Monthly contribution minus fixed basis", function (c) { return "=IF(OR(NOT(ISNUMBER(" + c + "20)),NOT(ISNUMBER(" + c + '25))),"N/A",ROUND(ROUND(' + c + "25*" + c + "20,2)-" + c + "22,2))"; });
    kpi("Payback Months", "Months to earn back Total Opening Cost", function (c) { return "=IF(NOT(ISNUMBER(" + c + '26)),"N/A",IF(' + c + '26<=0,"Never",IFERROR(ROUND(' + c + "12/" + c + '26,2),"Never")))'; });
    kpi("Cash Runway With Expected Sales (Months)", "Cash After Opening / Net Monthly Burn", function (c) {
      return "=IF(OR(NOT(ISNUMBER(" + c + "20)),NOT(ISNUMBER(" + c + '25))),"N/A",IF(' + c + '14<0,"Shortfall",IF(ROUND(' +
        c + "16-ROUND(" + c + "25*" + c + '20,2),2)<=0,"Unlimited",IFERROR(ROUND(' + c + "14/ROUND(" + c + "16-ROUND(" +
        c + "25*" + c + '20,2),2),2),"Unlimited"))))';
    });

    add([]);
    add(["SCENARIO ASSUMPTIONS (EDITABLE)"]);
    add(["Assumption", "Notes", "Base Plan"].concat(scenarios.map(function (s) { return safeCsvText(s.name); })));
    add(["One-Time Cost Factor", "Multiplies base one-time items", 1].concat(scenarios.map(function (s) { return s.one_time_factor; })));
    add(["Monthly Cost Factor", "Multiplies base monthly items", 1].concat(scenarios.map(function (s) { return s.monthly_factor; })));

    [
      [34, "Price per Unit", "Selling price per sale", "unit_price"],
      [35, "Variable Cost per Unit", "Direct cost per sale", "variable_cost_per_unit"],
      [36, "Expected Monthly Sales (Units)", "Assumed monthly volume", "monthly_units"],
      [37, "Fixed-Cost Override (Optional)", "Replaces monthly burn in break-even", "fixed_cost_override"]
    ].forEach(function (spec) {
      var r = spec[0], key = spec[3];
      var baseVal = (baseRev && baseRev[key] !== null && baseRev[key] !== undefined) ? baseRev[key] : "";
      var scVals = scenarios.map(function (s) {
        var ov = s.revenue_overrides || {};
        var sr = baseRevenueFields(s.analysis);
        if (Object.prototype.hasOwnProperty.call(ov, key) && ov[key] !== null && ov[key] !== undefined) return sr[key];
        return '=IF($C' + r + '="","",$C' + r + ")";
      });
      add([spec[1], spec[2], baseVal].concat(scVals));
    });

    add([]);
    add(["ONE-TIME OPENING COSTS (EDITABLE)"]);
    add(["Item", "Category", "Base Amount"].concat(scenarios.map(function (s) { return safeCsvText(s.name); })));
    if (otItems.length) {
      otItems.forEach(function (item, idx) {
        var r = otStart + idx;
        add([safeCsvText(item.name), safeCsvText(item.category), item.amount].concat(scenarios.map(function (s, si) {
          return hasOv(s, "one_time", item.name) ? s.analysis.one_time.items[idx].amount : "=ROUND($C" + r + "*" + colLetter(4 + si) + "$32,2)";
        })));
      });
    } else {
      add(["(none entered)", "", 0].concat(scenarios.map(function (s, si) { return "=ROUND($C" + otStart + "*" + colLetter(4 + si) + "$32,2)"; })));
    }
    add(["One-Time Subtotal", ""].concat(allCols.map(function (c) { return "=ROUND(SUM(" + c + otStart + ":" + c + otEnd + "),2)"; })));

    add([]);
    add(["MONTHLY RECURRING COSTS (EDITABLE)"]);
    add(["Item", "Category", "Base Amount"].concat(scenarios.map(function (s) { return safeCsvText(s.name); })));
    if (moItems.length) {
      moItems.forEach(function (item, idx) {
        var r = moStart + idx;
        add([safeCsvText(item.name), safeCsvText(item.category), item.amount].concat(scenarios.map(function (s, si) {
          return hasOv(s, "monthly", item.name) ? s.analysis.monthly.items[idx].amount : "=ROUND($C" + r + "*" + colLetter(4 + si) + "$33,2)";
        })));
      });
    } else {
      add(["(none entered)", "", 0].concat(scenarios.map(function (s, si) { return "=ROUND($C" + moStart + "*" + colLetter(4 + si) + "$33,2)"; })));
    }
    add(["Monthly Fixed Burn", ""].concat(allCols.map(function (c) { return "=ROUND(SUM(" + c + moStart + ":" + c + moEnd + "),2)"; })));

    return rows.map(function (row) { return row.map(csvCell).join(","); }).join("\n") + "\n";
  }

  var Calc = {
    LABEL: LABEL,
    DEFAULT_SCENARIOS: DEFAULT_SCENARIOS,
    check: check,
    analyze: analyze,
    applyScenario: applyScenario,
    compare: compare,
    computeRunway: computeRunway,
    computeBreakEven: computeBreakEven,
    roundTo: roundTo,
    round2: round2,
    formatNumber: formatNumber,
    formatMoney: formatMoney,
    formatQuantity: formatQuantity,
    runwayText: runwayText,
    buildXlsx: buildXlsx,
    renderSheetsCsv: renderSheetsCsv
  };

  if (typeof module !== "undefined" && module.exports) module.exports = Calc;
  root.Calc = Calc;

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () { startUI(Calc); });
    } else {
      startUI(Calc);
    }
  }

  // ================================================================ UI
  function startUI(C) {
    var samples = root.STARTUP_SAMPLES || [];
    var state = { data: null, scenario: "__base__" };
    var $ = function (id) { return document.getElementById(id); };
    var SVGNS = "http://www.w3.org/2000/svg";

    function el(tag, attrs, children) {
      var node = document.createElement(tag);
      Object.keys(attrs || {}).forEach(function (k) {
        if (k === "text") node.textContent = attrs[k];
        else if (k === "className") node.className = attrs[k];
        else node.setAttribute(k, attrs[k]);
      });
      (children || []).forEach(function (c) { node.appendChild(c); });
      return node;
    }
    function svg(tag, attrs, textContent) {
      var node = document.createElementNS(SVGNS, tag);
      Object.keys(attrs || {}).forEach(function (k) { node.setAttribute(k, attrs[k]); });
      if (textContent !== undefined) node.textContent = textContent;
      return node;
    }

    // Number inputs: blank -> field missing; non-numeric text stays text so
    // validation reports it exactly as the CLI would.
    function readNumber(str) {
      var s = String(str).trim();
      if (s === "") return undefined;
      var n = Number(s);
      return isFinite(n) ? n : s;
    }
    function setField(obj, key, value) {
      if (value === undefined) delete obj[key]; else obj[key] = value;
    }
    function showValue(v) { return v === undefined || v === null ? "" : String(v); }

    // ---------------------------------------------------------- samples
    var sel = $("sample-select");
    samples.forEach(function (s, i) {
      sel.appendChild(el("option", { value: String(i), text: s.name + " (synthetic)" }));
    });
    $("load-sample").addEventListener("click", function () { loadData(clone(samples[Number(sel.value)])); });
    $("start-blank").addEventListener("click", function () {
      loadData({
        name: "My business idea", currency: "USD", starting_cash: 0, contingency_pct: 10,
        one_time_costs: [], monthly_costs: []
      });
    });
    function currentReport() {
      var res = C.check(state.data);
      if (res.errors.length) { update(); return null; }
      return {
        label: res.model.label || "",
        analysis: C.analyze(res.model),
        comparison: C.compare(res.model),
        warnings: res.warnings
      };
    }
    function fileSlug(name) {
      return String(name || "startup-costs").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "startup-costs";
    }
    function triggerDownload(blob, filename) {
      var url = URL.createObjectURL(blob);
      var a = el("a", { href: url, download: filename });
      document.body.appendChild(a); a.click(); a.remove();
      if (typeof URL.revokeObjectURL === "function") setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    }
    $("export-xlsx").addEventListener("click", function () {
      var rep = currentReport();
      if (!rep) return;
      var bytes = C.buildXlsx(rep);
      triggerDownload(
        new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
        fileSlug(rep.analysis.name) + "-model.xlsx"
      );
    });
    $("export-sheets-csv").addEventListener("click", function () {
      var rep = currentReport();
      if (!rep) return;
      var csvText = C.renderSheetsCsv(rep);
      triggerDownload(
        new Blob([csvText], { type: "text/csv;charset=utf-8" }),
        fileSlug(rep.analysis.name) + "-formulas.csv"
      );
    });
    $("export-json").addEventListener("click", function () {
      var blob = new Blob([JSON.stringify(state.data, null, 2) + "\n"], { type: "application/json" });
      triggerDownload(blob, "startup-costs.json");
    });
    $("import-json").addEventListener("change", function (ev) {
      var file = ev.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        try { loadData(JSON.parse(reader.result)); }
        catch (e) { showProblems(["file: not valid JSON (" + e.message + ")"], []); }
      };
      reader.readAsText(file);
      ev.target.value = "";
    });

    function loadData(data) {
      state.data = data;
      state.scenario = "__base__";
      renderEditor();
      update();
    }

    // ----------------------------------------------------------- editor
    function bindBasics() {
      var d = state.data;
      $("biz-name").value = showValue(d.name);
      $("starting-cash").value = showValue(d.starting_cash);
      $("contingency").value = showValue(d.contingency_pct);
      $("currency").value = d.currency || "USD";
      var rev = isObject(d.revenue) ? d.revenue : null;
      $("has-revenue").checked = !!rev;
      $("revenue-fields").hidden = !rev;
      ["unit_price", "variable_cost_per_unit", "monthly_units", "fixed_cost_override"].forEach(function (k) {
        $("rev-" + k).value = rev ? showValue(rev[k]) : "";
      });
      var label = d.label || "";
      $("sample-label").textContent = label || "Your own figures: every number here is an assumption you entered.";
    }

    $("biz-name").addEventListener("input", function (e) { state.data.name = e.target.value; update(); });
    $("starting-cash").addEventListener("input", function (e) { setField(state.data, "starting_cash", readNumber(e.target.value)); update(); });
    $("contingency").addEventListener("input", function (e) { setField(state.data, "contingency_pct", readNumber(e.target.value)); update(); });
    $("currency").addEventListener("change", function (e) { state.data.currency = e.target.value; update(); });
    $("has-revenue").addEventListener("change", function (e) {
      if (e.target.checked) state.data.revenue = { unit_price: 10, variable_cost_per_unit: 4, monthly_units: 100 };
      else delete state.data.revenue;
      bindBasics(); update();
    });
    ["unit_price", "variable_cost_per_unit", "monthly_units", "fixed_cost_override"].forEach(function (k) {
      $("rev-" + k).addEventListener("input", function (e) {
        if (!isObject(state.data.revenue)) state.data.revenue = {};
        setField(state.data.revenue, k, readNumber(e.target.value));
        update();
      });
    });

    function renderRows(listKey, tbodyId, amountLabel) {
      var body = $(tbodyId);
      body.textContent = "";
      var list = Array.isArray(state.data[listKey]) ? state.data[listKey] : (state.data[listKey] = []);
      list.forEach(function (item, i) {
        var n = i + 1;
        var tr = el("tr");
        function cell(key, type, label) {
          var input = el("input", {
            type: type, value: showValue(item[key]), "aria-label": label + " (row " + n + ")"
          });
          if (type === "text" && key === "amount") input.setAttribute("inputmode", "decimal");
          input.addEventListener("input", function () {
            setField(item, key, key === "amount" ? readNumber(input.value) : input.value);
            update();
          });
          return el("td", {}, [input]);
        }
        tr.appendChild(el("td", { className: "rownum", text: String(n) }));
        tr.appendChild(cell("name", "text", "Item name"));
        tr.appendChild(cell("amount", "text", amountLabel));
        tr.appendChild(cell("category", "text", "Category"));
        var rm = el("button", { type: "button", className: "remove", text: "Remove",
          "aria-label": "Remove row " + n + (item.name ? " (" + item.name + ")" : "") });
        rm.addEventListener("click", function () {
          list.splice(i, 1); renderEditor(); update();
          // keep keyboard focus in the table instead of dropping it to <body>
          var rows = document.querySelectorAll("#" + tbodyId + " tr");
          var next = rows[Math.min(i, rows.length - 1)];
          if (next) next.querySelector("button").focus();
          else $(listKey === "one_time_costs" ? "add-one-time" : "add-monthly").focus();
        });
        tr.appendChild(el("td", {}, [rm]));
        body.appendChild(tr);
      });
    }
    $("add-one-time").addEventListener("click", function () { addRow("one_time_costs"); });
    $("add-monthly").addEventListener("click", function () { addRow("monthly_costs"); });
    function addRow(listKey) {
      state.data[listKey].push({ name: "", amount: 0, category: "" });
      renderEditor(); update();
      var rows = document.querySelectorAll("#" + (listKey === "one_time_costs" ? "one-time-rows" : "monthly-rows") + " tr");
      var last = rows[rows.length - 1];
      if (last) last.querySelector("input").focus();
    }

    function renderEditor() {
      bindBasics();
      renderRows("one_time_costs", "one-time-rows", "Amount");
      renderRows("monthly_costs", "monthly-rows", "Amount per month");
    }

    // ------------------------------------------------------- scenarios
    function renderScenarioSwitcher(model) {
      var box = $("scenario-switcher");
      box.textContent = "";
      var options = [{ value: "__base__", text: "As entered" }].concat(model.scenarios.map(function (s) {
        return { value: s.name, text: s.name };
      }));
      if (!options.some(function (o) { return o.value === state.scenario; })) state.scenario = "__base__";
      options.forEach(function (o, i) {
        var id = "scn-" + i;
        var input = el("input", { type: "radio", name: "scenario", id: id, value: o.value });
        input.checked = o.value === state.scenario;
        input.addEventListener("change", function () { state.scenario = o.value; update(); });
        box.appendChild(el("span", { className: "radio" }, [input, el("label", { "for": id, text: o.text })]));
      });
      var detail = $("scenario-detail");
      var sc = model.scenarios.filter(function (s) { return s.name === state.scenario; })[0];
      if (!sc) {
        detail.textContent = "Showing the costs exactly as entered (no scaling).";
        return;
      }
      var parts = ["One-time costs ×" + C.formatQuantity(sc.one_time_factor),
        "monthly costs ×" + C.formatQuantity(sc.monthly_factor)];
      sc.overrides.forEach(function (o) { parts.push(o.item + " set to " + C.formatMoney(o.amount, model.currency)); });
      if (hasKeys(sc.revenue)) Object.keys(sc.revenue).forEach(function (k) { parts.push(k + " = " + C.formatQuantity(sc.revenue[k])); });
      detail.textContent = (sc.description ? sc.description + " " : "") + "(" + parts.join("; ") + ")";
    }

    // --------------------------------------------------------- results
    function showProblems(errors, warnings) {
      var box = $("problems");
      box.textContent = "";
      if (errors.length) {
        box.appendChild(el("h3", { text: errors.length + " problem" + (errors.length === 1 ? "" : "s") + " to fix (nothing is calculated until they are fixed)" }));
        box.appendChild(el("ul", { className: "errors" }, errors.map(function (e) { return el("li", { text: e }); })));
      }
      if (warnings.length) {
        box.appendChild(el("h3", { text: "Warnings" }));
        box.appendChild(el("ul", { className: "warnings" }, warnings.map(function (w) { return el("li", { text: w }); })));
      }
      box.hidden = !errors.length && !warnings.length;
    }

    function setMsg(id, text, status) {
      var p = $(id);
      p.textContent = text || "";
      p.className = "msg " + (status || "");
      p.hidden = !text;
    }

    function stat(label, value) {
      return el("div", { className: "stat" }, [el("dt", { text: label }), el("dd", { text: value })]);
    }

    function all(selector, scope) {
      return Array.prototype.slice.call((scope || document).querySelectorAll(selector));
    }
    var TOP_INPUTS = { name: "biz-name", starting_cash: "starting-cash", contingency_pct: "contingency" };
    function markInvalid(errors) {
      all("#one-time-rows input").concat(all("#monthly-rows input"))
        .concat(["biz-name", "starting-cash", "contingency", "rev-unit_price", "rev-variable_cost_per_unit",
          "rev-monthly_units", "rev-fixed_cost_override"].map($))
        .forEach(function (input) { input.removeAttribute("aria-invalid"); });
      errors.forEach(function (e) {
        var m = e.match(/^(one_time_costs|monthly_costs) item (\d+)[^:]*: (?:missing required field |)"(name|amount|category)"/);
        if (m) {
          var row = all("#" + (m[1] === "one_time_costs" ? "one-time-rows" : "monthly-rows") + " tr")[Number(m[2]) - 1];
          if (row) all("input", row)[["name", "amount", "category"].indexOf(m[3])].setAttribute("aria-invalid", "true");
          return;
        }
        m = e.match(/^input: (?:missing required field |)"(\w+)"/);
        if (m && TOP_INPUTS[m[1]]) { $(TOP_INPUTS[m[1]]).setAttribute("aria-invalid", "true"); return; }
        m = e.match(/^revenue: (?:missing required field |)"(\w+)"/);
        if (m && document.getElementById("rev-" + m[1])) $("rev-" + m[1]).setAttribute("aria-invalid", "true");
      });
    }

    function update() {
      var res = C.check(state.data);
      showProblems(res.errors, res.warnings);
      markInvalid(res.errors);
      $("results").hidden = !!res.errors.length;
      if (res.errors.length) return;
      var model = res.model;
      renderScenarioSwitcher(model);
      var sc = model.scenarios.filter(function (s) { return s.name === state.scenario; })[0];
      var a = C.analyze(sc ? C.applyScenario(model, sc) : model);
      var cur = model.currency;
      var m = function (v) { return C.formatMoney(v, cur); };

      var totals = $("totals");
      totals.textContent = "";
      [stat("One-time subtotal", m(a.one_time.subtotal)),
        stat("Contingency (" + C.formatQuantity(a.one_time.contingency_pct) + "%)", m(a.one_time.contingency_amount)),
        stat("One-time total", m(a.one_time.total)),
        stat("Monthly burn", m(a.monthly.total)),
        stat("Cash after opening", m(a.runway.cash_after_one_time)),
        stat("Runway (no sales)", C.runwayText(a.runway, cur))
      ].forEach(function (n) { totals.appendChild(n); });

      setMsg("runway-msg", a.runway.message, a.runway.status);
      setMsg("runway-rev-msg", a.runway_with_revenue ? "With the assumed sales: " + a.runway_with_revenue.message : "",
        a.runway_with_revenue ? a.runway_with_revenue.status : "");
      drawBurn(a, cur);

      var be = a.break_even;
      setMsg("be-msg", be.message, be.status);
      setMsg("be-months-msg", be.months_message, be.months_status);
      drawBreakEven(be, cur);

      renderComparison(C.compare(model), cur);
    }

    function renderComparison(comp, cur) {
      var body = $("compare-rows");
      body.textContent = "";
      comp.scenarios.forEach(function (s) {
        var a = s.analysis, be = a.break_even;
        var beText = be.status === "ok" ? C.formatNumber(be.units_whole, 0) : be.status.replace("_", " ");
        var mt = be.months_to_break_even !== null ? C.formatNumber(be.months_to_break_even, 1) : be.months_status.replace("_", " ");
        var tr = el("tr", s.name === state.scenario ? { className: "current" } : {});
        tr.appendChild(el("th", { scope: "row", text: s.name }));
        [C.formatMoney(a.one_time.total, cur), C.formatMoney(a.monthly.total, cur), C.runwayText(a.runway, cur), beText, mt]
          .forEach(function (t) { tr.appendChild(el("td", { className: "num", text: t })); });
        body.appendChild(tr);
      });
      var ul = $("winners");
      ul.textContent = "";
      comp.winners.forEach(function (w) { ul.appendChild(el("li", { text: w.statement })); });
    }

    // ----------------------------------------------------------- charts
    var W = 640, H = 240, PAD_L = 72, PAD_R = 24, PAD_T = 16, PAD_B = 40;

    function axes(g, x0, x1, y0, y1, xLabel, yTicks, yFmt, sx, sy) {
      yTicks.forEach(function (v) {
        g.appendChild(svg("line", { x1: x0, x2: x1, y1: sy(v), y2: sy(v), "class": "gridline" }));
        g.appendChild(svg("text", { x: x0 - 8, y: sy(v) + 4, "text-anchor": "end", "class": "tick" }, yFmt(v)));
      });
      g.appendChild(svg("line", { x1: x0, x2: x1, y1: y0, y2: y0, "class": "axis" }));
      g.appendChild(svg("text", { x: x1, y: y0 + 30, "text-anchor": "end", "class": "tick" }, xLabel));
    }

    function niceTicks(lo, hi, count) {
      var span = hi - lo || 1;
      var step = Math.pow(10, Math.floor(Math.log10(span / count)));
      [1, 2, 2.5, 5, 10].some(function (f) { if (span / (step * f) <= count) { step *= f; return true; } return false; });
      var out = [];
      for (var v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v * 1e6) / 1e6);
      return out;
    }

    function hoverDot(g, x, y, cls, label) {
      // Pointer tooltip only: the chart is one role="img" whose <desc> and the
      // text panels beside it carry the same numbers for keyboard and screen readers.
      var hit = svg("circle", { cx: x, cy: y, r: 10, "class": "hit" });
      hit.appendChild(svg("title", {}, label));
      g.appendChild(svg("circle", { cx: x, cy: y, r: 4, "class": "dot " + cls }));
      g.appendChild(hit);
    }

    function drawBurn(a, cur) {
      var box = $("burn-chart");
      box.textContent = "";
      var r = a.runway;
      if (r.status === "shortfall") {
        box.appendChild(el("p", { className: "chart-note", text: "No burn-down chart: the business cannot open with this much starting cash." }));
        return;
      }
      var horizon = r.status === "finite" ? Math.min(24, Math.max(1, Math.floor(r.months) + 2)) : 12;
      var pts = [];
      for (var mth = 0; mth <= horizon; mth++) pts.push([mth, C.round2(r.cash_after_one_time - r.monthly_burn * mth)]);
      var vals = pts.map(function (p) { return p[1]; }).concat([0]);
      var hi = Math.max.apply(null, vals), lo = Math.min.apply(null, vals);
      var ticks = niceTicks(lo, hi, 4);
      lo = Math.min(lo, ticks[0]); hi = Math.max(hi, ticks[ticks.length - 1]);
      var sx = function (v) { return PAD_L + (W - PAD_L - PAD_R) * v / horizon; };
      var sy = function (v) { return PAD_T + (H - PAD_T - PAD_B) * (hi - v) / ((hi - lo) || 1); };
      var root = svg("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-labelledby": "burn-t burn-d", "class": "chart" });
      root.appendChild(svg("title", { id: "burn-t" }, "Cash left each month with no sales"));
      root.appendChild(svg("desc", { id: "burn-d" }, r.message));
      var g = svg("g");
      axes(g, PAD_L, W - PAD_R, sy(lo), sy(hi), "months after opening →", ticks, function (v) { return C.formatMoney(v, cur).replace(/\.00$/, ""); }, sx, sy);
      g.appendChild(svg("line", { x1: PAD_L, x2: W - PAD_R, y1: sy(0), y2: sy(0), "class": "zero" }));
      g.appendChild(svg("text", { x: W - PAD_R, y: sy(0) - 6, "text-anchor": "end", "class": "zero-label" }, "cash runs out"));
      g.appendChild(svg("path", { d: pts.map(function (p, i) { return (i ? "L" : "M") + sx(p[0]).toFixed(1) + " " + sy(p[1]).toFixed(1); }).join(" "), "class": "line s1" }));
      pts.forEach(function (p) {
        hoverDot(g, sx(p[0]), sy(p[1]), "s1", "Month " + p[0] + ": " + C.formatMoney(p[1], cur) + " left");
      });
      if (r.status === "finite") {
        var xz = sx(Math.min(r.months, horizon));
        g.appendChild(svg("text", { x: xz, y: sy(0) + 16, "text-anchor": "middle", "class": "callout" }, "≈ " + C.formatNumber(r.months, 1) + " months"));
      }
      root.appendChild(g);
      box.appendChild(root);
    }

    function drawBreakEven(be, cur) {
      var box = $("be-chart");
      box.textContent = "";
      if (be.status !== "ok") {
        box.appendChild(el("p", { className: "chart-note", text: be.status === "undefined"
          ? "No break-even chart: the revenue line never rises above the cost line because each sale does not cover its own variable cost."
          : "No break-even chart: add revenue assumptions to see one." }));
        return;
      }
      var maxU = Math.max(be.units * 2, (be.monthly_units || 0) * 1.15, 1);
      var steps = 20;
      var rev = [], cost = [];
      for (var i = 0; i <= steps; i++) {
        var u = maxU * i / steps;
        rev.push([u, u * be.unit_price]);
        cost.push([u, be.fixed_costs + u * be.variable_cost_per_unit]);
      }
      var hi = Math.max(rev[steps][1], cost[steps][1]);
      var ticks = niceTicks(0, hi, 4);
      hi = Math.max(hi, ticks[ticks.length - 1]);
      var sx = function (v) { return PAD_L + (W - PAD_L - PAD_R) * v / maxU; };
      var sy = function (v) { return PAD_T + (H - PAD_T - PAD_B) * (hi - v) / (hi || 1); };
      var root = svg("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-labelledby": "be-t be-d", "class": "chart" });
      root.appendChild(svg("title", { id: "be-t" }, "Break-even: monthly sales revenue versus total monthly cost"));
      root.appendChild(svg("desc", { id: "be-d" }, be.message));
      var g = svg("g");
      axes(g, PAD_L, W - PAD_R, sy(0), sy(hi), "units sold per month →", ticks, function (v) { return C.formatMoney(v, cur).replace(/\.00$/, ""); }, sx, sy);
      function path(points, cls) {
        g.appendChild(svg("path", { d: points.map(function (p, j) { return (j ? "L" : "M") + sx(p[0]).toFixed(1) + " " + sy(p[1]).toFixed(1); }).join(" "), "class": "line " + cls }));
      }
      path(cost, "s2");
      path(rev, "s1");
      g.appendChild(svg("text", { x: sx(maxU) - 4, y: sy(rev[steps][1]) - 8, "text-anchor": "end", "class": "direct" }, "Revenue"));
      g.appendChild(svg("text", { x: sx(maxU) - 4, y: sy(cost[steps][1]) + 18, "text-anchor": "end", "class": "direct" }, "Total cost"));
      var bx = sx(be.units), by = sy(be.revenue);
      g.appendChild(svg("line", { x1: bx, x2: bx, y1: by, y2: sy(0), "class": "guide" }));
      hoverDot(g, bx, by, "s1", "Break-even: " + C.formatNumber(be.units_whole, 0) + " units, " + C.formatMoney(be.revenue, cur) + " in sales");
      g.appendChild(svg("text", { x: bx + 8, y: by - 10, "class": "callout" }, "break-even ≈ " + C.formatNumber(be.units_whole, 0) + " units"));
      if (be.monthly_units) {
        var vx = sx(be.monthly_units);
        g.appendChild(svg("line", { x1: vx, x2: vx, y1: sy(hi), y2: sy(0), "class": "guide" }));
        g.appendChild(svg("text", { x: vx - 4, y: sy(hi) + 12, "text-anchor": "end", "class": "tick" }, "assumed volume"));
      }
      root.appendChild(g);
      box.appendChild(root);
    }

    // ---------------------------------------------------------- start
    if (samples.length) loadData(clone(samples[0]));
  }
})(typeof window !== "undefined" ? window : globalThis);
