require('dotenv').config();
const express = require('express');
const path = require('path');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const carbData = require('./carb-data.json');

// Build a compact food list for the AI prompt
const foodListText = carbData.map(f => `${f.food} | ${f.portion} | ${f.carbs}g`).join('\n');

app.get('/api/foods', (req, res) => {
  res.json(carbData);
});

app.post('/api/analyze', async (req, res) => {
  const { image } = req.body; // base64 image data
  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY not configured' });
  }

  try {
    const genAI = new GoogleGenerativeAI(apiKey);

    // Remove data URL prefix if present
    const base64Data = image.replace(/^data:image\/\w+;base64,/, '');
    const mimeMatch = image.match(/^data:(image\/\w+);base64,/);
    const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

    const prompt = `You are a food recognition assistant. Analyze this photo and identify all visible food items.

For each food item you see, respond ONLY with a JSON array. Each element should have:
- "food": the name of the food (be specific, e.g. "white rice" not just "rice")
- "estimatedWeight": estimated weight in grams based on visual portion size

Example response:
[{"food": "white rice", "estimatedWeight": 200}, {"food": "grilled chicken breast", "estimatedWeight": 150}]

If you cannot identify any food, return an empty array: []

IMPORTANT: Return ONLY the JSON array, no other text.`;

    const imageData = {
      inlineData: {
        data: base64Data,
        mimeType: mimeType,
      },
    };

    // Try models in order with retry + backoff
    const models = ['gemini-2.0-flash-lite', 'gemini-2.0-flash', 'gemini-1.5-flash'];
    let lastError = null;

    for (const modelName of models) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          if (attempt > 0) {
            // Exponential backoff: 2s, 4s
            await new Promise(r => setTimeout(r, 2000 * Math.pow(2, attempt - 1)));
          }
          const model = genAI.getGenerativeModel({ model: modelName });
          const result = await model.generateContent([prompt, imageData]);
          var responseText = result.response.text().trim();
          // Success — break out of both loops
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          const is429 = err.message && err.message.includes('429');
          if (!is429) break; // non-rate-limit error, try next model
        }
      }
      if (!lastError) break; // success
    }

    if (lastError) {
      const is429 = lastError.message && lastError.message.includes('429');
      if (is429) {
        return res.status(429).json({
          error: 'rate_limit',
          message: 'Gemini API rate limit reached. Please wait a moment and try again.',
        });
      }
      throw lastError;
    }
    // Extract JSON from response (handle markdown code blocks)
    let jsonStr = responseText;
    const codeBlockMatch = responseText.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (codeBlockMatch) {
      jsonStr = codeBlockMatch[1].trim();
    }

    const identifiedFoods = JSON.parse(jsonStr);

    // Match identified foods to our carb database
    const matches = identifiedFoods.map(identified => {
      const searchTerm = identified.food.toLowerCase();

      // Find best matches from our database
      const scored = carbData.map(dbFood => {
        const dbName = dbFood.food.toLowerCase();
        let score = 0;

        // Extract weight from portion string
        const weightMatch = dbFood.portion.match(/(\d+)\s*g/);
        const portionWeight = weightMatch ? parseInt(weightMatch[1]) : null;

        // Score based on word overlap
        const searchWords = searchTerm.split(/[\s,\-–]+/).filter(w => w.length > 2);
        const dbWords = dbName.split(/[\s,\-–]+/).filter(w => w.length > 2);

        for (const sw of searchWords) {
          for (const dw of dbWords) {
            if (dw.includes(sw) || sw.includes(dw)) score += 10;
            if (dw === sw) score += 5;
          }
        }

        if (dbName.includes(searchTerm)) score += 20;
        if (searchTerm.includes(dbName)) score += 15;

        return { ...dbFood, score, portionWeight };
      }).filter(f => f.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);

      // Calculate carbs based on estimated weight
      let calculatedCarbs = null;
      let bestMatch = scored[0] || null;

      if (bestMatch && bestMatch.portionWeight) {
        const carbsPer100g = (bestMatch.carbs / bestMatch.portionWeight) * 100;
        calculatedCarbs = Math.round((carbsPer100g * identified.estimatedWeight) / 100);
      } else if (bestMatch) {
        calculatedCarbs = bestMatch.carbs;
      }

      return {
        identified: identified.food,
        estimatedWeight: identified.estimatedWeight,
        calculatedCarbs,
        bestMatch: bestMatch ? {
          food: bestMatch.food,
          portion: bestMatch.portion,
          carbs: bestMatch.carbs,
          portionWeight: bestMatch.portionWeight,
        } : null,
        alternatives: scored.slice(0, 5).map(s => ({
          food: s.food,
          portion: s.portion,
          carbs: s.carbs,
          portionWeight: s.portionWeight,
        })),
      };
    });

    res.json({ matches });
  } catch (err) {
    console.error('Analysis error:', err);
    res.status(500).json({ error: 'Failed to analyze image: ' + err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Carb Tracker running on http://localhost:${PORT}`);
});
