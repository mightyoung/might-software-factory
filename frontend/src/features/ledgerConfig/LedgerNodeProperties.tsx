import type { LedgerConfiguration } from "./model";

type Workflow = NonNullable<LedgerConfiguration["workflow"]>;
type Node = Workflow["nodes"][number];
const actions = {
  enter: "进入节点", submit: "提交", approve: "通过", return: "退回",
} as const;
const rules = {
  hidden: "隐藏", readonly: "只读", editable: "可编辑", required: "可编辑且必填",
} as const;
const sources = {
  members: "指定成员", roles: "角色", positions: "岗位",
  departmentManager: "发起人的部门主管", field: "台账人员字段",
} as const;

function Choice({ label, value, options, change }: {
  label: string; value: string; options: Record<string, string>; change: (value: string) => void;
}) {
  return <label>{label}<select value={value} onChange={e => change(e.target.value)}>
    {value && !Object.hasOwn(options, value) && <option value={value}>{value}（不可用）</option>}
    {Object.entries(options).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
  </select></label>;
}

export default function LedgerNodeProperties({ node, fields, states, onChange }: {
  node: Node;
  fields: LedgerConfiguration["fields"];
  states: string[];
  onChange: (patch: Partial<Node>) => void;
}) {
  const approval = node.approval;
  function updateMap(name: "transitions" | "fieldRules", key: string, value: string) {
    const entries: Record<string, string> = { ...node[name], [key]: value };
    if (!value) delete entries[key];
    onChange({ [name]: entries });
  }
  function patchApproval<K extends keyof NonNullable<Node["approval"]>>(key: K, value: NonNullable<Node["approval"]>[K]) {
    if (approval) onChange({ approval: { ...approval, [key]: value } });
  }
  const stateOptions = {
    "": "保留当前状态", ...Object.fromEntries(states.filter(Boolean).map(state => [state, state])),
  };
  return <>
    <fieldset><legend>状态动作</legend>
      {Object.entries(actions).map(([key, label]) =>
        <Choice key={key} label={label + "后的状态"} options={stateOptions}
          value={node.transitions?.[key as keyof typeof actions] ?? ""} change={value => updateMap("transitions", key, value)} />)}
    </fieldset>
    <fieldset><legend>节点字段规则</legend>
      {fields.map((field, index) =>
        <Choice key={index} label={(field.label || field.key) + "的规则"}
          options={{ "": "沿用台账字段定义", ...rules }} value={node.fieldRules && Object.hasOwn(node.fieldRules, field.key) ? node.fieldRules[field.key] : ""}
          change={value => updateMap("fieldRules", field.key, value)} />)}
      {Object.keys(node.fieldRules ?? {}).filter(key => !fields.some(field => field.key === key)).map(key =>
        <button key={key} type="button" onClick={() => updateMap("fieldRules", key, "")}>移除失效规则 {key}</button>)}
    </fieldset>
    <fieldset><legend>审批人配置</legend>
      <Choice label="审批人来源" options={{ "": "未配置审批", ...sources }} value={approval?.source ?? ""}
        change={source => onChange({ approval: source ? {
          source: source as NonNullable<Node["approval"]>["source"], mode: approval?.mode ?? "any",
          targets: [], fallbackMember: approval?.fallbackMember,
        } : undefined })} />
      {approval && <>
        <Choice label="多人办理方式" options={{ any: "任一人办理", all: "全员会签", sequential: "按顺序办理" }}
          value={approval.mode} change={value => patchApproval("mode", value as typeof approval.mode)} />
        {approval.source === "field" ?
          <Choice label="存储成员标识的文本字段" value={approval.targets[0] ?? ""}
            options={{ "": "请选择字段", ...Object.fromEntries(fields.filter(field => field.key && field.type === "text")
              .map(field => [field.key, field.label || field.key])) }}
            change={value => patchApproval("targets", value ? [value] : [])} />
          : approval.source !== "departmentManager" && <label>
            审批目标（每行一个，按顺序）
            <textarea value={approval.targets.join("\n")} placeholder={sources[approval.source] + " UUID"} rows={4}
              onChange={e => patchApproval("targets", e.target.value ? e.target.value.split(/\r?\n/) : [])} />
          </label>}
        <label>待分派责任人成员标识
          <input placeholder="成员 UUID" maxLength={128} value={approval.fallbackMember ?? ""}
            onChange={e => patchApproval("fallbackMember", e.target.value || undefined)} />
        </label>
      </>}
    </fieldset>
  </>;
}
