# Udvash teacher portal reference

Base origin: `https://teacher.udvash-unmesh.com`. This is a protocol reference for an extension that drives the authenticated teacher portal. **Observed** means present in the supplied source/capture; **inferred** means derived from field names or implementation behavior and should be verified against the live portal.

## Listing flow

| Page | URL / parsing |
|---|---|
| Category list | `GET /Teacher/ScriptEvaluation/Index`. Categories are rows in a table with a `Pending` header and a `NewScriptEvaluationDetails` link. The link's `examId` identifies the category; row cells provide program, course, exam name, and pending count. **Observed in old code.** |
| Category details | Link target, typically `/Teacher/ScriptEvaluation/NewScriptEvaluationDetails?examId=<examId>`. Parse rows containing `.btnStartEvaluation`. **Observed in old code and button map.** |

Each start button carries these attributes: `data-examid`, `data-courseid`, `data-subjectid`, `data-uniqueset`, `data-uniquesetquestionserial`, `data-questionversion`, and `data-pendingquestion`. The last is the currently available student-script number; it can change as scripts are submitted. **Observed.**

Stable entry identity is the first six values joined in this order:

```text
<examId>~<courseId>~<subjectId>~<uniqueSet>~<uniqueSetQuestionSerial>~<questionVersion>
```

Do not include `pendingQuestion` in the stable identity. **Observed in old code; identity semantics are inferred from the code and documented behavior.**

## Evaluation pages

| Flow | Page path |
|---|---|
| SAQ | `/Teacher/SaqEvaluation/ExamSaqQuestionDisplay` |
| Online-written | `/Teacher/OnlineWrittenEvaluation/ExamOnlineWrittenQuestionDisplay` |

Both use query parameters `examId`, `courseId`, `subjectId`, `uniqueSet`, `uniqueSetQuestionSerial`, `questionVersion`, and `pendingQuestion`. Values come from the start button's matching `data-*` attributes. **Observed.** Example with placeholders:

```text
/Teacher/SaqEvaluation/ExamSaqQuestionDisplay?examId=<examId>&courseId=<courseId>&subjectId=<subjectId>&uniqueSet=<set>&uniqueSetQuestionSerial=<serial>&questionVersion=<version>&pendingQuestion=<pending>
```

The question and sample-answer content is in the evaluation page's question table header: `#SampleAns` is the sample-answer control; its nearest `<thead>` contains the question/reference. `#toggleCE` identifies the rendered answer after activation. The old code captures this rendered header; the supplied evidence does not establish the backing URL/host for question or sample-answer assets. **Observed in old code; backing asset host unknown.**

Student answer images are exposed through `questionImage_N[data-url]` and/or hidden `AnswerImagePaths[index]` URL fields; image order is read from `AnswerImagePaths[index].ImageOrder`. **Observed in old code.** Allowed storage URL families:

- SAQ: `https://ums-public-saq.s3-ap-southeast-1.amazonaws.com/StudentSaqExamImage/<object>`
- Online-written: `https://ums-public-online-written.s3-ap-southeast-1.amazonaws.com/StudentOnlineWrittenExamImage/<object>`

These host/path associations are observed in old code. Keep object names private; do not assume every page image is a student script.

## Evaluation form and submission

The form selectors used by old code are `#ExamSaqQuestionDisplayForm` and `#ExamOnlineWrittenQuestionDisplayForm`. The anti-forgery value is the form's hidden `__RequestVerificationToken`; serialize the current form, do not hardcode a token. **Observed.**

A real SAQ submit was captured as a URL-encoded `POST` to `/Teacher/SaqEvaluation/ExamSaqEvaluationOrExit` with these fields. Meanings below are **inferred from names and captured values**, except where marked observed:

| Field | Meaning / format |
|---|---|
| `AnnotationImage` | Evaluated page image as a data URL. Captured prefix was `data:image/jpeg;base64,`; payload is `<base64>`. **Observed.** |
| `ImageWidth`, `ImageHeight` | Output image dimensions, integer pixels. **Inferred; captured as integer dimensions.** |
| `ImageSize` | Decimal numeric value. **Observed; unit/scale is unknown** (captured value did not match encoded payload byte length). |
| `Marks` | Score as a string; captured as a decimal such as `0.0`. Empty is also seen in the separate Exit request. **Observed.** |
| `Id` | Evaluation/answer record identifier. **Inferred.** |
| `ExamsId`, `SubjectId`, `CourseId`, `StudentId` | Exam, subject, course, and student identifiers. **Inferred.** |
| `QuestionSerial`, `UniqueSet`, `QuestionVersion` | Evaluated question identity fields. **Inferred.** |
| `EvaluationStartTime` | Start timestamp formatted `MM/DD/YYYY HH:mm:ss` in the capture. **Observed.** |
| `FormSubmitText` | `Submit & Next` for submit. **Observed.** |
| `MarksPerQuestion` | Maximum marks available for the question. **Inferred.** |
| `EvaluationTime` | Captured as `5`; user reports this is a five-minute limit. After five minutes the portal does not eject the teacher, but submit silently fails to save. **Observed value; limit/effect user-reported.** |
| `TotalPendingCount` | Pending-count value; captured as `0`. **Observed; precise server semantics inferred.** |
| `StudentScriptType` | Script/evaluation type code; SAQ capture had `0`. **Observed value; code mapping inferred.** |
| `__RequestVerificationToken` | Anti-forgery token from the current form; value must remain secret. **Observed.** |

The capture establishes the SAQ submit shape only. **Online-written submit shape has not been captured.** Do not assume it is identical without a live capture.

## Running evaluation and Exit

Before opening an entry, the portal running check is a same-origin `POST` to:

```text
/Teacher/SaqEvaluation/CheckForRunningSaqOnlineWrittenExamEvaluation
```

The request uses cookies and `X-Requested-With: XMLHttpRequest`; it has no body. The response contains `isSuccess` and `runningDto`; nested DTO fields include `ExamId`, `CourseId`, `SubjectId`, `UniqueSet`, `UniqueSetQuestionSerial`, and `QuestionVersion`. **Observed live (2026-11-29), full reply of a running SAQ script:** the top level has `ExamId`, `SubjectId`, `UniqueSet`, `UniqueSetSerial` (the question serial), `Version`, `EvaluationStartDateTime` (ISO with offset), `TeacherId`, `ExamsStudentMarksSaqId` (filled) and `ExamsStudentMarksOnlineWrittenId` (0), and `StudentScriptType` 10. There is no top-level `CourseId`, `UniqueSetQuestionSerial` or `QuestionVersion` (reading those names gave a key with blanks). The nested `SaqExamEvaluationPendingDetailOnlinePortalDto` holds the script row: `CourseId`, `UniqueSetQuestionSerial`, `Version`, `StudentId`, `ExamsStudentMarksSaqId`, `ExamsDetailsId`, `ImagePath`, `IsEvaluating` and more; the online-written and top-student variants are null. `StudentScriptType` 10 on a SAQ script means it is not the flow (the list page treats 10 as a regular student's script); the flow is whichever `ExamsStudentMarks…Id` is filled. The question key plus `StudentId` names one script. The question serial is the portal's own numbering, not the label the teacher sees (a `U1-Q3` question can have serial 2), so messages name a question by matching its key against the question list. Old code mapped `StudentScriptType` 10 to online-written; the live reply above shows that is wrong.

The check represents a running evaluation for the teacher account, so a different running identity means the account is occupied even if a requested URL looks valid. Treat a redirected/mismatched evaluation as sticky portal state; compare the hidden form identity with the requested identity. **Observed in old code; account-level interpretation inferred from behavior.**

Explicit Exit loads the running evaluation URL and POSTs its current form action, serializing hidden fields and setting `FormSubmitText=Exit`; then check again to confirm the running record cleared. Old code selects either evaluation form. The captured Online-written Exit request used:

```text
/Teacher/OnlineWrittenEvaluation/ExamOnlineWrittenEvaluationOrExit
```

**Observed.** The captured URL-encoded Exit body had `__RequestVerificationToken`, `AnswerImagePaths[0].AnnotationImage`, `AnswerImagePaths[0].AnswerImageId`, `AnswerImagePaths[0].ImageWidth`, `AnswerImagePaths[0].ImageHeight`, `AnswerImagePaths[0].ImageSize`, `AnswerImagePaths[0].ImageOrder`, `Marks`, `Id`, `ExamsId`, `SubjectId`, `CourseId`, `StudentId`, `QuestionSerial`, `UniqueSet`, `QuestionVersion`, `EvaluationStartTime`, `FormSubmitText`, `MarksPerQuestion`, `EvaluationTime`, `TotalPendingCount`, and `StudentScriptType`. The captured annotation value was empty and `FormSubmitText=Exit`; identifiers and other values are omitted. Meanings match the field descriptions above where shared; nested image fields describe an answer-image slot (**inferred**). Do not auto-exit while navigating; Exit changes account state. The SAQ-specific Exit endpoint was not separately captured.

A captured redirect URL used `redirectMsg=Error! No running script found. Displaying new script.` **Observed in the local capture.** Treat this as a portal redirect/status message, not a successful script identity or submission receipt. Other sticky redirects should be detected by checking the resulting path and hidden form IDs.

## Login detection

A login page is detected by URL path matching `/Teacher/Account/Login` (case-insensitive) **or** the presence of `#Username` / `input[name="Username"]`. **Observed in old code.**

## Live findings (2026-11-04)

Observed on the live portal while building `navigate`/`scrape`/`release`:

- **Release.** The portal's own "switch without completing existing scripts?" path is `POST /Teacher/SaqEvaluation/RemoveCurrentRunningOnlineWrittenExamEvaluation` (XHR, no body, replies `{isSuccess, messasge}`). It clears whatever script is running; `release` uses it, then re-checks.
- **Exit button** is `#questionEvaluationExitBtn`: it sets `FormSubmitText=Exit` and submits the form; the portal then shows the category details page.
- **Question and sample answer** are HTML text in the legacy SutonnyMJ (Bijoy ASCII) font encoding, so the raw text is not Bangla Unicode. `scrape` therefore captures them as a full-height image of `#SampleAns`'s `<thead>` plus `#toggleCE`, shown. The content script draws that region itself (`lib/draw-reference.ts`: the DOM copied into an SVG with its fonts and images inlined, other sites' files fetched by the extension). That needs no screen, so it works with the screen off, the window minimised or another tab in front, and the tab is neither brought to front nor scrolled. If the drawing fails or takes over 60 s, the photo falls back to the old way: scrolled into view a screen at a time and stitched from `chrome.tabs.captureVisibleTab` shots. `script.json` records `referenceDrawn`.
- **How the sample answer shows (seen live 2026-12-04).** `#SampleAns` runs `$("#toggleCE").toggle()`: no animation. The page uses MathJax 3.2.2 with the portal's `/Scripts/mathjax-sutonnymj.js` helper. It marks SutonnyMJ labels in formulas and, for formulas typeset inside the hidden answer, empties each one, keeps its TeX in `data-sutonnymj-src`, and typesets it again the first time it is seen on screen (an IntersectionObserver). The photo was taken before that: a screenshot measured the region too short and missed the bottom of the answer, and a drawing of a hidden tab (which is never "seen") had blank gaps where the formulas go. When the answer is shown for the photo, the extension now does the helper's step itself before measuring (`lib/unseen-math.ts`, run in the page's own world), so both ways measure and show every formula. Checked live on a Bangla math script: drawing and screenshot both complete to the bottom. In drawings, MathJax's spacing comes out slightly wider than on screen, which is fine for the solver.
- **Student image** is `[data-url]` on `#questionImage` (`.sliderImage`), drawn into a Toast UI image editor canvas. The form pre-fills `ImageWidth`/`ImageHeight` with the image's size (800×302 seen) and `ImageSize` (KB, e.g. `39.90`).
- **Submit** (`#newSubmit`, "Submit & Next") exports each edited canvas with `toDataURL({ format: "jpeg", quality: 1 })` into the annotation field, and refuses without at least one annotation ("Please put a single annotate in this answer").
- **`EvaluationTime` in the page code is a minimum wait, in seconds.** `countdown()` starts at `EvaluationTime` (5), keeps Submit disabled until it passes 0, then enables it; nothing in the page expires the script. Whether the *server* rejects late submits (the reported 5-minute behaviour) is not visible in the page and is unverified.
- The details page's Start button first POSTs the running check; if a script is running it asks to switch (the release call above), otherwise it loads `ExamSaqQuestionDisplay` with the button's `data-*` values.

## Live submit (2026-11-26)

One SAQ script was submitted live, with the teacher's approval, to confirm the submit path:

- **Question table.** Each `NewScriptEvaluationDetails` row has the columns Serial, Program, Course, `[Code] Exam & Subject`, Version (English/Bangla), Question, Pending and Action. The Question column holds unit-and-question labels such as `U2-Q16`, not plain numbers. The same label can appear twice, once for each Version.
- **What the page's own submit does.** `formSubmit()` refuses unless an editor has a `draw-line` or `text` annotation. For each annotated editor it writes `toDataURL({format: "jpeg", quality: 1})` into `input.questionImage[name=AnnotationImage]`; that input's class is the slider id. It then checks the marks and calls `submitEvaluationForm("Submit & Next")`, which sets `#FormSubmitText`, disables the buttons and calls the native `form.submit()`.
- **How the extension must submit.** A click on `#newSubmit` from the extension fails, because the extension's annotations are not in the Toast UI editor. Instead the extension fills `AnnotationImage` (a JPEG data URL of the annotated page) and `Marks`, sets `FormSubmitText=Submit & Next`, and calls the form's native `submit()`. The editor's canvas uses the image's natural size; `cssMaxWidth` only scales the display. `ImageWidth`/`ImageHeight` stay prefilled with the original size and are left alone.
- **Receipt.** The portal redirects to the same `ExamSaqQuestionDisplay` URL with `redirectMsg=SuccessFully Update`. The category's pending count dropped by one.
- **"Switch without completing" leaves a stale page.** `RemoveCurrentRunningOnlineWrittenExamEvaluation` frees the account, but a tab on the evaluation page keeps showing that script. Submitting from it is refused (`redirectMsg=Error! No running script found. Displaying new script.`) and the portal opens and locks a new script of the question instead. Prefer the page's Exit button, and move a tab off the page after the switch call. **Observed live.**
- **Submit & Next opens the next script.** After the redirect, the *next* pending script of that question is already open and locked to the account: it has a new `EvaluationStartTime`, and `TotalPendingCount` reads 0 on that page. To stop, Exit it (`#questionEvaluationExitBtn`); that puts it back in the queue, and the running check then returns `runningDto: null`.
- **Review page.** `/Teacher/ScriptEvaluation/TeacherEvaluationReview` has a date-range search (default: today) and a DataTable loaded from `/Teacher/ScriptEvaluation/LoadTeacherEvaluationReviewDataTable`. Each row's "Review All" opens `/Teacher/SaqReview/ExamSaqAnswerReviewDisplay?ExamsDetailsId=…`; its form, `ExamSaqReviewDisplayAnswered`, shows the stored image and `Marks` and allows re-marking. The submitted script had **not** appeared in the list about 2 minutes after submitting; only older rows from another exam were listed. Whether this is a delay or a separate filter is unverified.
- **Not yet seen:** what the portal shows after the *last* pending script of a question is submitted. The extension treats only `redirectMsg=SuccessFully Update` in the resulting URL as a confirmed save; anything else makes the driver stop without resubmitting.
