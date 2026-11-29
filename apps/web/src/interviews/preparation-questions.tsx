import type { AssessmentDraft } from "@studio/contracts";
import { ListChecks, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { PreparationStatusPanel, usePreparation } from "../preparation/status";
import { limitText } from "./scorecard";

type Questions = AssessmentDraft["questions"];
type Question = Questions[number];
const maxQuestions = 50;
const maxLength = 500;
const comparable = (text: string) =>
	text.trim().replace(/\s+/gu, " ").toLowerCase();

function QuestionSuggestion({
	question,
	index,
	added,
	disabled,
	onAdd,
}: {
	question: Question;
	index: number;
	added: boolean;
	disabled: boolean;
	onAdd: (question: Question) => void;
}) {
	const [text, setText] = useState(question.text);
	const [editing, setEditing] = useState(false);
	const input = useRef<HTMLTextAreaElement>(null);
	const edit = useRef<HTMLButtonElement>(null);
	const id = useId();
	useEffect(() => {
		if (editing) input.current?.focus();
	}, [editing]);
	return (
		<li className="min-w-0 space-y-2 py-3 text-sm [overflow-wrap:anywhere]">
			{editing ? (
				<Field>
					<FieldLabel htmlFor={id}>Suggested question {index + 1}</FieldLabel>
					<Textarea
						ref={input}
						id={id}
						value={text}
						rows={2}
						maxLength={2 * maxLength}
						onChange={(event) =>
							setText(limitText(event.target.value, maxLength))
						}
					/>
				</Field>
			) : (
				<p className="leading-relaxed font-medium">{text}</p>
			)}
			<div className="flex flex-wrap gap-1">
				<Button
					ref={edit}
					type="button"
					size="sm"
					variant="ghost"
					disabled={disabled || added}
					onClick={() => {
						if (editing) {
							setText(question.text);
							requestAnimationFrame(() => edit.current?.focus());
						}
						setEditing(!editing);
					}}
				>
					{editing ? "Cancel edit" : "Edit suggestion"}
				</Button>
				<Button
					type="button"
					size="sm"
					variant="outline"
					disabled={disabled || added || !text.trim()}
					onClick={() => {
						onAdd({ id: question.id, text: text.trim() });
						setEditing(false);
					}}
				>
					{added ? "Added" : "Add suggested question"}
				</Button>
			</div>
		</li>
	);
}

export function PrivateQuestions({
	questions,
	onChange,
	preparationPath,
	staffId,
	attemptRevision,
	disabled,
}: {
	questions: Questions;
	onChange: (update: (previous: Questions) => Questions) => void;
	preparationPath: string;
	staffId: string;
	attemptRevision: number;
	disabled: boolean;
}) {
	const preparation = usePreparation(preparationPath, true, staffId);
	const previousRevision = useRef(attemptRevision);
	const { refetch } = preparation.query;
	useEffect(() => {
		if (attemptRevision === previousRevision.current) return;
		previousRevision.current = attemptRevision;
		void refetch();
	}, [attemptRevision, refetch]);
	const data = preparation.query.data?.proposal;
	const suggestions = data?.task === "questions" ? data.questions : undefined;
	const prefix = useId();
	const focus = useRef<string>(null);
	useEffect(() => {
		if (!focus.current) return;
		document.getElementById(`${prefix}-${focus.current}`)?.focus();
		focus.current = null;
	});
	function add(question: Question) {
		focus.current = question.id;
		onChange((previous) => {
			if (
				previous.length >= maxQuestions ||
				previous.some(({ id }) => id === question.id)
			)
				return previous;
			return [...previous, question];
		});
	}
	return (
		<div className="@container/question-plan min-w-0">
			<div className="grid min-w-0 gap-5 @min-[36rem]/question-plan:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)]">
				<div className="min-w-0 space-y-3">
					<div className="flex items-center gap-2 border-b border-border pb-2">
						<ListChecks className="size-4 text-muted-foreground" aria-hidden />
						<p className="text-sm font-semibold">Question plan</p>
					</div>
					{questions.length === 0 && (
						<p className="max-w-[36ch] text-sm leading-relaxed text-muted-foreground">
							{suggestions?.length
								? "Add your own question or choose one from the suggestions."
								: "Add the first question for this round."}
						</p>
					)}
					{questions.map((question, index) => (
						<Field key={question.id}>
							<FieldLabel htmlFor={`${prefix}-${question.id}`}>
								Question {index + 1}
							</FieldLabel>
							<div className="flex items-start gap-2">
								<Textarea
									id={`${prefix}-${question.id}`}
									className="min-w-0 field-sizing-fixed resize-y"
									rows={2}
									maxLength={2 * maxLength}
									value={question.text}
									onChange={(event) => {
										const text = limitText(event.target.value, maxLength);
										onChange((previous) =>
											previous.map((row) =>
												row.id === question.id ? { ...row, text } : row,
											),
										);
									}}
								/>
								<Button
									type="button"
									variant="ghost"
									size="icon-sm"
									aria-label={`Remove question ${index + 1}`}
									onClick={() => {
										focus.current =
											(questions[index + 1] ?? questions[index - 1])?.id ??
											"add";
										onChange((previous) =>
											previous.filter(({ id }) => id !== question.id),
										);
									}}
								>
									<Trash2 />
								</Button>
							</div>
						</Field>
					))}
					<Button
						id={`${prefix}-add`}
						type="button"
						variant="outline"
						size="sm"
						disabled={disabled || questions.length >= maxQuestions}
						onClick={() => add({ id: crypto.randomUUID(), text: "" })}
					>
						<Plus /> Add question
					</Button>
				</div>
				<PreparationStatusPanel
					label="AI question suggestions"
					preparation={preparation}
				>
					{suggestions &&
						(suggestions.length === 0 ? (
							<p className="text-sm text-muted-foreground">
								No questions were suggested.
							</p>
						) : (
							<ul className="divide-y divide-border">
								{suggestions.map((question, index) => (
									<QuestionSuggestion
										key={question.id}
										question={question}
										index={index}
										added={questions.some(
											({ id, text }) =>
												id === question.id ||
												comparable(text) === comparable(question.text),
										)}
										disabled={disabled || questions.length >= maxQuestions}
										onAdd={add}
									/>
								))}
							</ul>
						))}
				</PreparationStatusPanel>
			</div>
		</div>
	);
}
