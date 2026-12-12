const express = require("express");
const { groq, MODEL } = require("../services/groqClient");
const { STUDY_PLAN_SYSTEM_PROMPT } = require("../services/prompts");
const { requireString, LIMITS, sendValidationError, validationError } = require("../utils/validation");

const router = express.Router();

router.post("/study-plan", async (req, res) => {
  try {
    const { subject, examDate, hoursPerDay } = req.body;

    let validatedSubject;
    let validatedExamDate;
    let validatedHours;
    try {
      validatedSubject = requireString(subject, "subject", LIMITS.subjectChars);
      validatedExamDate = requireString(examDate, "examDate", 40);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(validatedExamDate)) {
        throw validationError("examDate must use YYYY-MM-DD format.", "examDate");
      }
      validatedHours = Number(hoursPerDay);
      if (!Number.isFinite(validatedHours) || validatedHours <= 0 || validatedHours > 24) {
        throw validationError("hoursPerDay must be a number between 0 and 24.", "hoursPerDay");
      }
    } catch (error) {
      if (sendValidationError(res, error)) return;
      throw error;
    }

    const completion = await groq.chat.completions.create({
      messages: [
        {
          role: "system",
          content: STUDY_PLAN_SYSTEM_PROMPT,
        },
        {
          role: "user",
          content: `
Subject: ${validatedSubject}

Exam Date: ${validatedExamDate}

Hours Per Day: ${validatedHours}
`,
        },
      ],
      model: MODEL,
    });

    const plan = completion.choices[0]?.message?.content;
    if (typeof plan !== "string" || !plan.trim()) {
      throw new Error("Groq returned an empty study plan");
    }

    res.json({
      plan,
    });
  } catch (error) {
    console.error("STUDY PLAN ERROR:", error.code || error.message);

    res.status(500).json({
      error: "Study plan failed",
    });
  }
});

module.exports = router;
