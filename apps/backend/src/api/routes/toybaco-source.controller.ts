import { Controller, Get, Res } from '@nestjs/common';
import { Response } from 'express';
import { toybacoSourceArchiveUrl } from '@gitroom/nestjs-libraries/toybaco/source-archive-offer';

// The corresponding source (AGPL-3.0) of the running build. This controller is in the
// authenticated controller list, so AuthMiddleware answers 401 before it runs when the
// request carries no valid session.
@Controller('/toybaco/source')
export class ToybacoSourceController {
  @Get('/')
  async source(@Res() response: Response) {
    response.setHeader('Cache-Control', 'no-store');
    const location = await toybacoSourceArchiveUrl();
    if (!location) {
      response
        .status(503)
        .type('text/plain; charset=utf-8')
        .send('対応ソースを確認できません。時間をおいて再度お試しください。');
      return;
    }
    response.redirect(302, location);
  }
}
